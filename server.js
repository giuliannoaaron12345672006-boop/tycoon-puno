'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const { BOARD, GROUP_COLORS, CHANCE, CHEST } = require('./board');

const PORT = process.env.PORT || 3000;
const PUB = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
const COLORS = ['#e74c3c', '#3498db', '#2ecc71', '#f1c40f', '#9b59b6', '#e67e22'];
const START_CASH = 1500, SALARY = 200, JAIL_FINE = 50, MAX_PLAYERS = 6;

const GROUPS = {};
BOARD.forEach((sq, i) => { if (sq.type === 'prop') (GROUPS[sq.group] = GROUPS[sq.group] || []).push(i); });
const STATIONS = BOARD.map((s, i) => (s.type === 'station' ? i : -1)).filter(i => i >= 0);
const UTILS = BOARD.map((s, i) => (s.type === 'util' ? i : -1)).filter(i => i >= 0);

class GErr extends Error {}
const need = (c, m) => { if (!c) throw new GErr(m); };

// ---------- HTTP ----------
const server = http.createServer((req, res) => {
  let u;
  try { u = decodeURIComponent(req.url.split('?')[0]); } catch (e) { res.writeHead(400); return res.end(); }
  if (u === '/') u = '/index.html';
  if (u === '/board.json') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ BOARD, GROUP_COLORS }));
  }
  const f = path.normalize(path.join(PUB, u));
  if (!f.startsWith(PUB + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(f, (e, d) => {
    if (e) { res.writeHead(404); return res.end('No encontrado'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(d);
  });
});

// ---------- Utilidades ----------
const rooms = new Map();
const shuffle = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const rid = () => { const L = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; let c; do { c = Array.from({ length: 4 }, () => L[Math.floor(Math.random() * L.length)]).join(''); } while (rooms.has(c)); return c; };
const tok = () => Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
const clean = (n, d) => (String(n || '').replace(/[<>]/g, '').trim().slice(0, 14) || d);
const log = (s, t) => { s.log.push(t); if (s.log.length > 80) s.log.shift(); };

function newRoom() {
  const s = {
    code: rid(), phase: 'lobby', turn: 0, dice: [0, 0], doubles: 0, extra: false,
    players: [], owners: {}, houses: {}, mort: {}, log: [], chat: [],
    auction: null, trade: null, debt: null, pendingBuy: null, pendingMove: null, card: null, winner: null,
    chance: shuffle(CHANCE), chest: shuffle(CHEST), last: Date.now(),
  };
  rooms.set(s.code, s);
  return s;
}
const alive = s => s.players.filter(p => !p.bankrupt);
const ownedBy = (s, i) => Object.keys(s.owners).filter(k => s.owners[k] === i).map(Number).sort((a, b) => a - b);
const fullGroup = (s, i, group) => GROUPS[group].every(q => s.owners[q] === i);

function publicState(s) {
  return {
    code: s.code, phase: s.phase, turn: s.turn, dice: s.dice, doubles: s.doubles,
    players: s.players.map((p, i) => ({ idx: i, name: p.name, color: p.color, pos: p.pos, cash: p.cash, jail: p.jail, jailTurns: p.jailTurns, jailCards: p.jailCards, bankrupt: p.bankrupt, connected: !!p.ws })),
    owners: s.owners, houses: s.houses, mort: s.mort, log: s.log.slice(-40), chat: s.chat.slice(-40),
    auction: s.auction, trade: s.trade, debt: s.debt, pendingBuy: s.pendingBuy, card: s.card, winner: s.winner,
  };
}
function broadcast(s) {
  const st = publicState(s);
  s.players.forEach((p, i) => { if (p.ws && p.ws.readyState === 1) p.ws.send(JSON.stringify({ t: 'state', you: i, s: st })); });
}
const send = (ws, o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };

// ---------- Motor ----------
function rentOf(s, pos) {
  const sq = BOARD[pos], owner = s.owners[pos];
  if (sq.type === 'prop') {
    const h = s.houses[pos] || 0;
    if (h > 0) return sq.rent[h];
    return fullGroup(s, owner, sq.group) ? sq.rent[0] * 2 : sq.rent[0];
  }
  if (sq.type === 'station') {
    const n = STATIONS.filter(q => s.owners[q] === owner).length;
    return 25 * Math.pow(2, n - 1);
  }
  const n = UTILS.filter(q => s.owners[q] === owner).length;
  return (n === 1 ? 4 : 10) * (s.dice[0] + s.dice[1]);
}

function charge(s, p, amt, to, why) {
  // to: null (banco) o arreglo de indices de acreedores (reparte en partes iguales)
  if (amt <= 0) return true;
  if (p.cash >= amt) { payOut(s, p, amt, to); return true; }
  s.debt = { amt, to, why: why || '' };
  s.phase = 'debt';
  log(s, `${p.name} debe S/${amt} y no le alcanza el efectivo: debe vender, hipotecar o declararse en bancarrota.`);
  return false;
}
function payOut(s, p, amt, to) {
  p.cash -= amt;
  if (to && to.length) {
    const part = Math.floor(amt / to.length);
    to.forEach(i => { s.players[i].cash += part; });
  }
}

function sendToJail(s, p) {
  p.pos = 10; p.jail = true; p.jailTurns = 0; s.extra = false; s.doubles = 0;
  log(s, `${p.name} va a la cárcel.`);
}
function moveBy(s, p, steps) {
  const np = p.pos + steps;
  if (np >= 40) { p.cash += SALARY; log(s, `${p.name} pasa por la Salida y cobra S/${SALARY}.`); }
  p.pos = np % 40;
  land(s, p);
}
function moveTo(s, p, to, collect) {
  if (collect && to < p.pos) { p.cash += SALARY; log(s, `${p.name} pasa por la Salida y cobra S/${SALARY}.`); }
  p.pos = to;
  land(s, p);
}
function land(s, p) {
  const sq = BOARD[p.pos];
  log(s, `${p.name} cae en ${sq.name}.`);
  switch (sq.type) {
    case 'prop': case 'station': case 'util': {
      const owner = s.owners[p.pos];
      if (owner === undefined) { s.phase = 'buy'; s.pendingBuy = p.pos; return; }
      if (owner === p.idx || s.mort[p.pos]) return;
      const r = rentOf(s, p.pos);
      log(s, `${p.name} paga S/${r} de alquiler a ${s.players[owner].name}.`);
      charge(s, p, r, [owner], 'Alquiler de ' + sq.name);
      return;
    }
    case 'tax': log(s, `${p.name} paga S/${sq.amount} de impuestos.`); charge(s, p, sq.amount, null, sq.name); return;
    case 'gotojail': sendToJail(s, p); return;
    case 'chance': case 'chest': {
      const deck = sq.type === 'chance' ? s.chance : s.chest;
      const c = deck.shift();
      if (c.a !== 'jailcard') deck.push(c);
      s.card = { text: c.text, who: p.name, kind: sq.type };
      log(s, `${p.name} saca una carta: ${c.text}`);
      applyCard(s, p, c);
      return;
    }
    default: return;
  }
}
function applyCard(s, p, c) {
  switch (c.a) {
    case 'money': if (c.v >= 0) p.cash += c.v; else charge(s, p, -c.v, null, 'Carta'); break;
    case 'goto': moveTo(s, p, c.to, true); break;
    case 'back': p.pos = (p.pos + 40 - c.v) % 40; land(s, p); break;
    case 'jail': sendToJail(s, p); break;
    case 'jailcard': p.jailCards++; break;
    case 'repair': {
      let tot = 0;
      ownedBy(s, p.idx).forEach(q => { const h = s.houses[q] || 0; tot += h === 5 ? c.H : h * c.h; });
      if (tot > 0) charge(s, p, tot, null, 'Reparaciones');
      break;
    }
    case 'payall': {
      const others = alive(s).filter(o => o.idx !== p.idx).map(o => o.idx);
      charge(s, p, c.v * others.length, others, 'Fiesta');
      break;
    }
    case 'collectall':
      alive(s).filter(o => o.idx !== p.idx).forEach(o => { const t = Math.min(o.cash, c.v); o.cash -= t; p.cash += t; });
      break;
  }
}
function settled(s) { if (!['buy', 'debt', 'auction'].includes(s.phase)) after(s); }
function after(s) {
  s.pendingBuy = null;
  if (checkWin(s)) return;
  const p = s.players[s.turn];
  if (p.bankrupt) return nextTurn(s);
  if (s.extra) { s.phase = 'roll'; s.extra = false; log(s, `${p.name} sacó dobles y vuelve a tirar.`); }
  else s.phase = 'end';
}
function nextTurn(s) {
  if (checkWin(s)) return;
  let i = s.turn;
  do { i = (i + 1) % s.players.length; } while (s.players[i].bankrupt);
  s.turn = i; s.doubles = 0; s.extra = false; s.phase = 'roll'; s.card = null; s.pendingBuy = null; s.pendingMove = null;
  log(s, `Turno de ${s.players[i].name}.`);
}
function checkWin(s) {
  const a = alive(s);
  if (s.phase !== 'lobby' && a.length === 1) {
    s.phase = 'over'; s.winner = a[0].idx; s.auction = null; s.trade = null; s.debt = null;
    log(s, `¡${a[0].name} gana la partida!`);
    return true;
  }
  return false;
}

function doBankrupt(s, p, voluntary) {
  const creditor = s.debt && s.debt.to && s.debt.to.length === 1 ? s.debt.to[0] : null;
  const multi = s.debt && s.debt.to && s.debt.to.length > 1 ? s.debt.to : null;
  // casas se venden al banco a mitad de precio
  ownedBy(s, p.idx).forEach(q => { const h = s.houses[q] || 0; if (h) { p.cash += h * BOARD[q].house / 2; s.houses[q] = 0; } });
  ownedBy(s, p.idx).forEach(q => {
    if (creditor !== null) s.owners[q] = creditor;
    else { delete s.owners[q]; delete s.mort[q]; }
  });
  if (creditor !== null) { s.players[creditor].cash += p.cash; s.players[creditor].jailCards += p.jailCards; }
  else if (multi) { const part = Math.floor(p.cash / multi.length); multi.forEach(i => { s.players[i].cash += part; }); }
  p.cash = 0; p.jailCards = 0; p.bankrupt = true; p.jail = false;
  log(s, `${p.name} ${voluntary ? 'abandona la partida' : 'se declara en bancarrota'}${creditor !== null ? ' y entrega todo a ' + s.players[creditor].name : ''}.`);
  if (s.trade && (s.trade.from === p.idx || s.trade.to === p.idx)) s.trade = null;
  if (s.auction) {
    s.auction.active = s.auction.active.filter(i => i !== p.idx);
    if (s.auction.bidder === p.idx) { s.auction.bidder = null; s.auction.bid = 0; }
    checkAuction(s);
  }
  if (checkWin(s)) return;
  if (s.turn === p.idx) { s.debt = null; if (s.phase !== 'auction') nextTurn(s); }
}

function checkAuction(s) {
  const a = s.auction; if (!a) return;
  let end = false, winner = null;
  if (a.active.length === 0) end = true;
  else if (a.active.length === 1 && a.bidder === a.active[0]) { end = true; winner = a.bidder; }
  if (!end) return;
  if (winner !== null) {
    const w = s.players[winner];
    w.cash -= a.bid; s.owners[a.pos] = winner;
    log(s, `${w.name} gana la subasta de ${BOARD[a.pos].name} por S/${a.bid}.`);
  } else log(s, `Nadie ofertó por ${BOARD[a.pos].name}.`);
  s.auction = null;
  if (s.phase === 'auction') { s.phase = 'end'; after(s); }
}

// ---------- Gestion de propiedades ----------
function checkOwn(s, i, q) {
  need(Number.isInteger(q) && BOARD[q], 'Casilla inválida');
  need(s.owners[q] === i, 'Esa propiedad no es tuya');
}
function groupHas(s, q, f) { const g = BOARD[q].group; return GROUPS[g].some(f); }
function canManage(s) { need(['roll', 'buy', 'end', 'debt'].includes(s.phase), 'No puedes hacerlo ahora'); }

function build(s, i, q) {
  canManage(s); checkOwn(s, i, q);
  const sq = BOARD[q]; need(sq.type === 'prop', 'Solo se construye en propiedades');
  need(fullGroup(s, i, sq.group), 'Necesitas todo el grupo de color');
  need(!groupHas(s, q, x => s.mort[x]), 'Hay propiedades hipotecadas en el grupo');
  const h = s.houses[q] || 0; need(h < 5, 'Ya tiene hotel');
  need(GROUPS[sq.group].every(x => (s.houses[x] || 0) >= h), 'Construye de forma pareja en el grupo');
  need(s.players[i].cash >= sq.house, 'No te alcanza el dinero');
  s.players[i].cash -= sq.house; s.houses[q] = h + 1;
  log(s, `${s.players[i].name} construye ${h + 1 === 5 ? 'un hotel' : 'una casa'} en ${sq.name}.`);
}
function sellHouse(s, i, q) {
  canManage(s); checkOwn(s, i, q);
  const sq = BOARD[q]; const h = s.houses[q] || 0; need(h > 0, 'No hay casas que vender');
  need(GROUPS[sq.group].every(x => (s.houses[x] || 0) <= h), 'Vende de forma pareja en el grupo');
  s.houses[q] = h - 1; s.players[i].cash += sq.house / 2;
  log(s, `${s.players[i].name} vende una casa de ${sq.name}.`);
}
function mortgage(s, i, q) {
  canManage(s); checkOwn(s, i, q);
  need(!s.mort[q], 'Ya está hipotecada');
  if (BOARD[q].type === 'prop') need(!groupHas(s, q, x => (s.houses[x] || 0) > 0), 'Vende primero las casas del grupo');
  s.mort[q] = true; s.players[i].cash += BOARD[q].price / 2;
  log(s, `${s.players[i].name} hipoteca ${BOARD[q].name}.`);
}
function unmortgage(s, i, q) {
  canManage(s); checkOwn(s, i, q);
  need(s.mort[q], 'No está hipotecada');
  const cost = Math.ceil(BOARD[q].price / 2 * 1.1);
  need(s.players[i].cash >= cost, 'No te alcanza el dinero (S/' + cost + ')');
  s.players[i].cash -= cost; delete s.mort[q];
  log(s, `${s.players[i].name} levanta la hipoteca de ${BOARD[q].name}.`);
}

// ---------- Tratos ----------
function validTradeSide(s, from, side) {
  need(side && Array.isArray(side.props), 'Trato inválido');
  const cash = Math.floor(Number(side.cash) || 0);
  need(cash >= 0, 'Cantidad inválida');
  const props = [...new Set(side.props.map(Number))];
  props.forEach(q => {
    need(BOARD[q] && s.owners[q] === from, 'Una propiedad del trato ya no pertenece a su dueño');
    if (BOARD[q].type === 'prop') need(!groupHas(s, q, x => (s.houses[x] || 0) > 0), 'No se puede tratar un grupo con casas');
  });
  return { cash, props };
}
function validateTrade(s, t) {
  const A = s.players[t.from], B = s.players[t.to];
  need(A && B && !A.bankrupt && !B.bankrupt, 'Jugador inválido');
  const give = validTradeSide(s, t.from, t.give), get = validTradeSide(s, t.to, t.get);
  need(give.cash <= A.cash, A.name + ' no tiene ese dinero');
  need(get.cash <= B.cash, B.name + ' no tiene ese dinero');
  need(give.cash + get.cash + give.props.length + get.props.length > 0, 'El trato está vacío');
  return { give, get };
}

// ---------- Mensajes ----------
function handle(ws, m) {
  if (!m || typeof m.t !== 'string') return;
  if (m.t === 'create') {
    const s = newRoom();
    join(ws, s, clean(m.name, 'Jugador 1'));
    return;
  }
  if (m.t === 'join') {
    const s = rooms.get(String(m.code || '').toUpperCase().trim());
    need(s, 'No existe esa sala');
    need(s.phase === 'lobby', 'La partida ya empezó');
    need(s.players.length < MAX_PLAYERS, 'La sala está llena (máx. 6)');
    join(ws, s, clean(m.name, 'Jugador ' + (s.players.length + 1)));
    return;
  }
  if (m.t === 'rejoin') {
    const s = rooms.get(String(m.code || '').toUpperCase());
    need(s, 'La sala ya no existe');
    const p = s.players.find(x => x.token === m.token);
    need(p, 'No se encontró tu sesión');
    if (p.ws && p.ws !== ws) { try { p.ws.close(); } catch (e) { /* noop */ } }
    p.ws = ws; ws.code = s.code; ws.idx = p.idx;
    send(ws, { t: 'joined', code: s.code, token: p.token, idx: p.idx });
    broadcast(s);
    return;
  }
  const s = rooms.get(ws.code);
  need(s, 'No estás en una sala');
  s.last = Date.now();
  const i = ws.idx, p = s.players[i], cur = s.players[s.turn];
  const myTurn = () => { need(s.turn === i, 'No es tu turno'); need(!p.bankrupt, 'Estás eliminado'); };

  switch (m.t) {
    case 'start':
      need(i === 0, 'Solo el anfitrión inicia'); need(s.phase === 'lobby', 'Ya empezó');
      s.players = s.players.filter(x => x.ws); s.players.forEach((x, k) => { x.idx = k; x.color = COLORS[k]; x.ws.idx = k; });
      need(s.players.length >= 2, 'Se necesitan al menos 2 jugadores conectados');
      s.phase = 'roll'; s.turn = 0; log(s, '¡Comienza la partida! Turno de ' + s.players[0].name + '.');
      break;
    case 'roll': {
      myTurn(); need(s.phase === 'roll', 'No puedes tirar ahora');
      s.card = null;
      const d1 = 1 + Math.floor(Math.random() * 6), d2 = 1 + Math.floor(Math.random() * 6);
      s.dice = [d1, d2]; const dbl = d1 === d2;
      log(s, `${p.name} tira los dados: ${d1} y ${d2}.`);
      if (p.jail) {
        if (dbl) { p.jail = false; p.jailTurns = 0; s.extra = false; log(s, `${p.name} sacó dobles y sale de la cárcel.`); moveBy(s, p, d1 + d2); }
        else {
          p.jailTurns++;
          if (p.jailTurns >= 3) {
            log(s, `${p.name} cumplió 3 turnos: paga S/${JAIL_FINE} y sale.`);
            if (!charge(s, p, JAIL_FINE, null, 'Fianza')) { s.pendingMove = d1 + d2; break; }
            p.jail = false; p.jailTurns = 0; s.extra = false; moveBy(s, p, d1 + d2);
          } else { s.phase = 'end'; log(s, `${p.name} sigue en la cárcel.`); break; }
        }
      } else {
        if (dbl) { s.doubles++; if (s.doubles >= 3) { log(s, `${p.name} sacó 3 dobles seguidos.`); sendToJail(s, p); s.phase = 'end'; break; } } else s.doubles = 0;
        s.extra = dbl;
        moveBy(s, p, d1 + d2);
      }
      settled(s);
      break;
    }
    case 'jailPay':
      myTurn(); need(s.phase === 'roll' && p.jail, 'No estás en la cárcel');
      need(p.cash >= JAIL_FINE, 'No te alcanza el dinero');
      p.cash -= JAIL_FINE; p.jail = false; p.jailTurns = 0; log(s, `${p.name} paga S/${JAIL_FINE} y sale de la cárcel.`);
      break;
    case 'jailCard':
      myTurn(); need(s.phase === 'roll' && p.jail, 'No estás en la cárcel'); need(p.jailCards > 0, 'No tienes la carta');
      p.jailCards--; p.jail = false; p.jailTurns = 0; s.chance.push({ text: 'Sales libre de la cárcel. Guarda esta carta.', a: 'jailcard' });
      log(s, `${p.name} usa su carta y sale de la cárcel.`);
      break;
    case 'buy': {
      myTurn(); need(s.phase === 'buy', 'No hay nada que comprar');
      const q = s.pendingBuy, price = BOARD[q].price;
      need(p.cash >= price, 'No te alcanza el dinero');
      p.cash -= price; s.owners[q] = i; log(s, `${p.name} compra ${BOARD[q].name} por S/${price}.`);
      s.phase = 'end'; after(s);
      break;
    }
    case 'decline': {
      myTurn(); need(s.phase === 'buy', 'No hay nada que subastar');
      const q = s.pendingBuy;
      s.auction = { pos: q, bid: 0, bidder: null, active: alive(s).map(x => x.idx) };
      s.phase = 'auction'; s.pendingBuy = null;
      log(s, `${p.name} no compra: ¡subasta de ${BOARD[q].name}!`);
      break;
    }
    case 'bid': {
      need(s.phase === 'auction' && s.auction, 'No hay subasta'); const a = s.auction;
      need(a.active.includes(i), 'Ya te retiraste de la subasta');
      const amt = Math.floor(Number(m.amount));
      need(amt > a.bid, 'Debes superar la oferta actual'); need(amt <= p.cash, 'No te alcanza el dinero');
      a.bid = amt; a.bidder = i; log(s, `${p.name} ofrece S/${amt}.`);
      checkAuction(s);
      break;
    }
    case 'pass': {
      need(s.phase === 'auction' && s.auction, 'No hay subasta'); const a = s.auction;
      need(a.active.includes(i), 'Ya te retiraste'); need(a.bidder !== i, 'Tienes la oferta más alta');
      a.active = a.active.filter(x => x !== i); log(s, `${p.name} se retira de la subasta.`);
      checkAuction(s);
      break;
    }
    case 'end':
      myTurn(); need(s.phase === 'end', 'Aún no puedes terminar el turno');
      nextTurn(s);
      break;
    case 'payDebt': {
      myTurn(); need(s.phase === 'debt' && s.debt, 'No tienes deudas'); need(p.cash >= s.debt.amt, 'Aún no te alcanza: vende o hipoteca');
      payOut(s, p, s.debt.amt, s.debt.to); log(s, `${p.name} salda su deuda de S/${s.debt.amt}.`); s.debt = null;
      if (s.pendingMove !== null) { const mv = s.pendingMove; s.pendingMove = null; p.jail = false; p.jailTurns = 0; s.extra = false; s.phase = 'roll'; moveBy(s, p, mv); settled(s); }
      else { s.phase = 'end'; after(s); }
      break;
    }
    case 'bankrupt':
      myTurn(); need(s.phase === 'debt' && s.debt, 'Solo puedes declararte en bancarrota con una deuda');
      doBankrupt(s, p, false);
      break;
    case 'leave':
      need(s.phase !== 'lobby' && s.phase !== 'over', 'No aplica'); need(!p.bankrupt, 'Ya estás eliminado');
      doBankrupt(s, p, true);
      break;
    case 'kick': {
      need(i === 0, 'Solo el anfitrión'); const t = s.players[m.idx]; need(t && !t.bankrupt && !t.ws, 'Solo puedes expulsar a jugadores desconectados');
      need(s.phase !== 'over', 'No aplica');
      if (s.phase === 'lobby') { s.players.splice(m.idx, 1); s.players.forEach((x, k) => { x.idx = k; x.color = COLORS[k]; if (x.ws) x.ws.idx = k; }); }
      else doBankrupt(s, t, true);
      break;
    }
    case 'build': build(s, i, Number(m.sq)); break;
    case 'sell': sellHouse(s, i, Number(m.sq)); break;
    case 'mortgage': mortgage(s, i, Number(m.sq)); break;
    case 'unmortgage': unmortgage(s, i, Number(m.sq)); break;
    case 'tradeOffer': {
      need(['roll', 'buy', 'end', 'debt'].includes(s.phase), 'No puedes tratar ahora'); need(!p.bankrupt, 'Estás eliminado'); need(!s.trade, 'Ya hay un trato abierto');
      const to = Number(m.to); need(s.players[to] && to !== i, 'Jugador inválido');
      const t = { from: i, to, give: m.give, get: m.get };
      const v = validateTrade(s, t); t.give = v.give; t.get = v.get; s.trade = t;
      log(s, `${p.name} propone un trato a ${s.players[to].name}.`);
      break;
    }
    case 'tradeAccept': {
      need(s.trade && s.trade.to === i, 'No hay un trato para ti');
      const t = s.trade; let v;
      try { v = validateTrade(s, t); } catch (e) { s.trade = null; throw e; }
      const A = s.players[t.from], B = s.players[t.to];
      A.cash += v.get.cash - v.give.cash; B.cash += v.give.cash - v.get.cash;
      v.give.props.forEach(q => { s.owners[q] = t.to; }); v.get.props.forEach(q => { s.owners[q] = t.from; });
      s.trade = null; log(s, `${B.name} acepta el trato con ${A.name}.`);
      break;
    }
    case 'tradeReject':
      need(s.trade && (s.trade.to === i || s.trade.from === i), 'No hay trato');
      log(s, s.trade.to === i ? `${p.name} rechaza el trato.` : `${p.name} cancela su propuesta.`); s.trade = null;
      break;
    case 'chat': {
      const text = String(m.text || '').replace(/[<>]/g, '').trim().slice(0, 200);
      if (text) { s.chat.push({ name: p.name, color: p.color, text }); if (s.chat.length > 60) s.chat.shift(); }
      break;
    }
    default: return;
  }
  broadcast(s);
}

function join(ws, s, name) {
  const idx = s.players.length;
  const p = { idx, name, color: COLORS[idx], token: tok(), ws, pos: 0, cash: START_CASH, jail: false, jailTurns: 0, jailCards: 0, bankrupt: false };
  s.players.push(p);
  ws.code = s.code; ws.idx = idx;
  send(ws, { t: 'joined', code: s.code, token: p.token, idx });
  log(s, `${name} se une a la sala.`);
  broadcast(s);
}

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server, maxPayload: 16 * 1024 });
wss.on('connection', ws => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    try { handle(ws, m); } catch (e) {
      if (e instanceof GErr) send(ws, { t: 'error', msg: e.message });
      else { console.error(e); send(ws, { t: 'error', msg: 'Error interno del servidor' }); }
    }
  });
  ws.on('close', () => {
    const s = rooms.get(ws.code); if (!s) return;
    const p = s.players[ws.idx];
    if (p && p.ws === ws) {
      p.ws = null;
      broadcast(s);
    }
  });
});
setInterval(() => {
  wss.clients.forEach(ws => { if (!ws.isAlive) return ws.terminate(); ws.isAlive = false; try { ws.ping(); } catch (e) { /* noop */ } });
  const now = Date.now();
  rooms.forEach((s, c) => { if (now - s.last > 6 * 3600e3 && s.players.every(p => !p.ws)) rooms.delete(c); });
}, 30000);

if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`\n  Tycoon Puno listo en http://localhost:${PORT}`);
    const nets = require('os').networkInterfaces();
    Object.values(nets).flat().filter(n => n && n.family === 'IPv4' && !n.internal).forEach(n => console.log(`  En tu red local:  http://${n.address}:${PORT}`));
    console.log('');
  });
}
module.exports = { server };
