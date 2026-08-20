function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!))
}

export const RIICHI_WATCH_SURFACE = {
  aspectRatio: '16 / 9',
  fit: 'contain' as const,
  background: '#1a1410',
}

function spectatorScript(matchId: string, gameBaseUrl: string): string {
  return `<script>
    const matchId = ${JSON.stringify(matchId)};
    const url = ${JSON.stringify(gameBaseUrl)} + '/v1/spectate/' + encodeURIComponent(matchId);
    const winds = ['east', 'south', 'west', 'north'];
    const labels = { east: '東', south: '南', west: '西', north: '北' };
    const relNames = ['self', 'right', 'across', 'left'];
    const HONOR = { '1z': '東', '2z': '南', '3z': '西', '4z': '北', '5z': '白', '6z': '發', '7z': '中' };
    const SUIT = { m: '万', p: '筒', s: '索' };
    let pov = 'east';
    let lastData = null;

    function relName(from, role) {
      return relNames[(winds.indexOf(role) - winds.indexOf(from) + 4) % 4];
    }
    function windWord(role) {
      return labels[role] || role || '';
    }
    function endedText(ended) {
      if (!ended) return '';
      if (ended.kind === 'scored') {
        return (ended.standings || []).map(function (s) {
          return windWord(s.role || s.seat) + ':' + s.score;
        }).join(' ') || '终局';
      }
      if (ended.kind === 'winner') return '1st ' + windWord(ended.winnerSeat || ended.winnerPlayerId);
      if (ended.kind === 'draw') return 'draw';
      if (ended.kind === 'cancelled') return 'cancelled' + (ended.reason ? ' (' + ended.reason + ')' : '');
      return JSON.stringify(ended);
    }
    function tileEl(code, extra) {
      const el = document.createElement('span');
      el.className = 'tile' + (extra ? ' ' + extra : '');
      if (!code) {
        el.classList.add('back');
        return el;
      }
      el.title = code;
      const red = code.charAt(0) === 'r';
      const body = red ? code.slice(1) : code;
      const honor = HONOR[body];
      if (honor) {
        el.classList.add('honor');
        if (body === '5z') el.classList.add('dragon-white');
        if (body === '6z') el.classList.add('dragon-green');
        if (body === '7z') el.classList.add('dragon-red');
        el.textContent = honor;
        return el;
      }
      const n = body.charAt(0);
      const suit = body.charAt(1);
      el.classList.add(suit === 'm' ? 'man' : suit === 'p' ? 'pin' : 'sou');
      if (red) el.classList.add('aka');
      const rank = document.createElement('span');
      rank.className = 'rank';
      rank.textContent = red ? ('赤' + n) : n;
      const mark = document.createElement('span');
      mark.className = 'suit-mark';
      mark.textContent = SUIT[suit] || suit || '';
      el.appendChild(rank);
      el.appendChild(mark);
      return el;
    }
    function renderMeld(meld, ownerIndex) {
      const wrap = document.createElement('span');
      wrap.className = 'meld';
      const tiles = (meld.tiles || []).slice();
      const called = meld.calledTile;
      const concealed = !!meld.concealed || meld.type === 'ankan';
      const from = typeof meld.calledFrom === 'number' ? meld.calledFrom : null;
      const fromRel = from === null ? 0 : (from - ownerIndex + 4) % 4;
      if (concealed && tiles.length >= 4) {
        tiles.forEach(function (code, i) {
          wrap.appendChild(tileEl((i === 1 || i === 2) ? null : code));
        });
        return wrap;
      }
      let order = tiles.slice();
      if (called && from !== null && meld.type !== 'chi') {
        const rest = [];
        let found = null;
        order.forEach(function (t) {
          if (found === null && t === called) found = t;
          else rest.push(t);
        });
        if (found) {
          if (fromRel === 3) order = [found].concat(rest);
          else if (fromRel === 1) order = rest.concat([found]);
          else {
            const mid = Math.floor(rest.length / 2);
            order = rest.slice(0, mid).concat([found], rest.slice(mid));
          }
        }
      }
      let calledUsed = false;
      order.forEach(function (code) {
        const markCalled = called && code === called && from !== null && !calledUsed;
        if (markCalled) calledUsed = true;
        wrap.appendChild(tileEl(code, markCalled ? 'called' : ''));
      });
      return wrap;
    }
    function renderClosed(el, player, faceUp) {
      el.textContent = '';
      const tiles = player.hand;
      if (faceUp && Array.isArray(tiles) && tiles.length) {
        const drawn = player.drawn;
        let skipped = false;
        tiles.forEach(function (code) {
          if (!skipped && drawn && code === drawn) {
            skipped = true;
            return;
          }
          el.appendChild(tileEl(code));
        });
        if (drawn) {
          const gap = document.createElement('span');
          gap.className = 'drawn-gap';
          el.appendChild(gap);
          el.appendChild(tileEl(drawn, 'drawn'));
        }
        return;
      }
      const n = player.tileCount || 0;
      for (let i = 0; i < n; i++) el.appendChild(tileEl(null));
    }
    function renderRiver(el, discards, highlight) {
      el.textContent = '';
      (discards || []).forEach(function (code, i) {
        const last = highlight && i === discards.length - 1;
        el.appendChild(tileEl(code, last ? 'last' : ''));
      });
    }
    function renderSeat(role, data, obs) {
      const seat = document.querySelector('[data-seat="' + role + '"]');
      if (!seat) return;
      const rel = relName(pov, role);
      const r = (data.roster || []).find(function (x) { return x.seat === role; }) || {};
      const p = (obs.players || []).find(function (x) { return x.role === role; }) || {};
      const waiting = (obs.waitingOn || []).indexOf(role) >= 0 && data.status === 'playing';
      const first = data.ended && (data.ended.standings || []).find(function (s) { return s.rank === 1 && s.role === role; });
      const won = !!first;
      seat.className = 'seat ' + rel + (waiting ? ' to-move' : '') + (won ? ' winner' : '');
      const name = seat.querySelector('.name');
      if (name) name.textContent = r.username ? '@' + r.username : (r.playerId || '等待入座');
      const score = seat.querySelector('.score');
      const pts = obs.scores && typeof obs.scores[role] === 'number' ? obs.scores[role] : 0;
      if (score) score.textContent = String(pts);
      const flags = [];
      if (obs.dealer === role) flags.push('庄');
      if (p.riichi) flags.push('立直');
      const flagEl = seat.querySelector('.flags');
      if (flagEl) flagEl.textContent = flags.join(' · ');
      const ownerIndex = winds.indexOf(role);
      const melds = seat.querySelector('.melds');
      if (melds) {
        melds.textContent = '';
        (p.melds || []).forEach(function (m) { melds.appendChild(renderMeld(m, ownerIndex)); });
      }
      renderClosed(seat.querySelector('.closed'), p, rel === 'self');
      const last = obs.lastAction;
      const highlight = last && last.type === 'discard' && last.role === role;
      renderRiver(seat.querySelector('.river'), p.discards || [], highlight);
    }
    function render(data) {
      lastData = data;
      const obs = data.observation || {};
      const parts = [data.status || 'unknown'];
      if (data.status === 'playing' || data.status === 'ended') {
        parts.push('东' + (obs.roundNumber || 1));
        if (typeof obs.honba === 'number') parts.push('本场 ' + obs.honba);
        if (typeof obs.riichiSticks === 'number') parts.push('供托 ' + obs.riichiSticks);
        if (typeof obs.wallRemaining === 'number') parts.push('余牌 ' + obs.wallRemaining);
      }
      if (obs.waitingOn && obs.waitingOn.length && data.status === 'playing') {
        parts.push('等待 ' + obs.waitingOn.map(windWord).join('/'));
      }
      if (data.ended) parts.push(endedText(data.ended));
      document.getElementById('status').textContent = parts.join(' · ');

      const center = document.getElementById('center');
      center.textContent = '';
      const doraRow = document.createElement('div');
      doraRow.className = 'dora';
      const doraLabel = document.createElement('span');
      doraLabel.className = 'dora-label';
      doraLabel.textContent = '宝牌';
      doraRow.appendChild(doraLabel);
      const dora = obs.doraIndicators || [];
      if (dora.length) dora.forEach(function (code) { doraRow.appendChild(tileEl(code)); });
      else {
        const empty = document.createElement('span');
        empty.className = 'muted';
        empty.textContent = '—';
        doraRow.appendChild(empty);
      }
      center.appendChild(doraRow);
      if (obs.lastAction && obs.lastAction.tile) {
        const lastWrap = document.createElement('div');
        lastWrap.className = 'last-act';
        lastWrap.appendChild(tileEl(obs.lastAction.tile, 'last'));
        const cap = document.createElement('div');
        cap.className = 'last-cap';
        cap.textContent = windWord(obs.lastAction.role) + ' ' + (obs.lastAction.type || '');
        lastWrap.appendChild(cap);
        center.appendChild(lastWrap);
      }

      winds.forEach(function (role) { renderSeat(role, data, obs); });
      document.querySelectorAll('[data-pov]').forEach(function (btn) {
        btn.classList.toggle('on', btn.getAttribute('data-pov') === pov);
      });
    }
    function setPov(role) {
      if (winds.indexOf(role) < 0) return;
      pov = role;
      if (lastData) render(lastData);
      else {
        winds.forEach(function (w) {
          const seat = document.querySelector('[data-seat="' + w + '"]');
          if (seat) seat.className = 'seat ' + relName(pov, w);
        });
        document.querySelectorAll('[data-pov]').forEach(function (btn) {
          btn.classList.toggle('on', btn.getAttribute('data-pov') === pov);
        });
      }
    }
    document.getElementById('winds').addEventListener('click', function (e) {
      const btn = e.target.closest('[data-pov]');
      if (btn) setPov(btn.getAttribute('data-pov'));
    });
    document.getElementById('table').addEventListener('click', function (e) {
      const sit = e.target.closest('[data-sit]');
      if (sit) setPov(sit.getAttribute('data-sit'));
    });
    async function tick() {
      try {
        const res = await fetch(url, { headers: { Accept: 'application/json' } });
        if (!res.ok) throw new Error(String(res.status));
        render(await res.json());
      } catch {
        document.getElementById('status').textContent = 'unavailable';
      }
    }
    tick();
    setInterval(tick, 1000);
  </script>`
}

function seatMarkup(role: string, label: string, rel: string): string {
  return `<div class="seat ${rel}" data-seat="${role}">
      <div class="orient">
        <button type="button" class="plate" data-sit="${role}">
          <span class="wind">${label}</span>
          <span class="name">等待入座</span>
          <span class="score">0</span>
          <span class="flags"></span>
        </button>
        <div class="row-hand">
          <div class="melds"></div>
          <div class="closed"></div>
        </div>
        <div class="river"></div>
      </div>
    </div>`
}

/**
 * Public watch page. No forms, no move controls, no ticket.
 * `embed=1` is the iframe surface filling the frame.
 */
export function renderSpectatorHtml(
  matchId: string,
  spectatorUrl: string,
  gameBaseUrl: string,
  options: { embed?: boolean } = {},
): string {
  const embed = options.embed === true
  const script = spectatorScript(matchId, gameBaseUrl)
  const aspect = RIICHI_WATCH_SURFACE.aspectRatio
  const bg = RIICHI_WATCH_SURFACE.background
  const table = `<div class="watch">
    <header class="hud">
      <p id="status">loading…</p>
      <div class="winds" id="winds">
        <button type="button" data-pov="east" class="on">東</button>
        <button type="button" data-pov="south">南</button>
        <button type="button" data-pov="west">西</button>
        <button type="button" data-pov="north">北</button>
      </div>
    </header>
    <div class="table" id="table">
      <div class="felt">
        ${seatMarkup('east', '東', 'self')}
        ${seatMarkup('south', '南', 'right')}
        ${seatMarkup('west', '西', 'across')}
        ${seatMarkup('north', '北', 'left')}
        <div class="center" id="center"></div>
      </div>
    </div>
  </div>`
  const css = `
    :root { color-scheme: dark; }
    html, body { margin: 0; }
    body { font-family: ui-sans-serif, system-ui, sans-serif; background: ${bg}; color: #f2e6d0; }
    .watch { display: flex; flex-direction: column; min-height: 0; }
    .hud { flex: 0 0 auto; }
    #status { margin: 0; padding: 0.35rem 0.7rem 0.15rem; font-size: clamp(0.8rem, 2.1cqh, 1.1rem); font-weight: 600; text-align: center; }
    .winds { display: flex; justify-content: center; gap: 0.3rem; padding: 0 0.4rem 0.3rem; }
    .winds button, .plate {
      appearance: none; font: inherit; color: inherit; cursor: pointer;
      background: #241c16; border: 1px solid #3d3228;
    }
    .winds button {
      border-radius: 4px; padding: 0.12rem 0.55rem; font-size: clamp(0.8rem, 2cqh, 1.05rem); color: #c4b49a;
    }
    .winds button.on { background: #d4a84b; color: #1a1410; border-color: #d4a84b; font-weight: 700; }
    .table { flex: 1; min-height: 0; padding: 0.3rem 0.45rem 0.45rem; box-sizing: border-box; }
    .felt {
      container-type: size;
      display: grid;
      grid-template-columns: minmax(0, 18%) minmax(0, 1fr) minmax(0, 18%);
      grid-template-rows: minmax(0, 24%) minmax(0, 1fr) minmax(0, 34%);
      gap: 0.35rem;
      height: 100%;
      box-sizing: border-box;
      padding: 0.45rem;
      background: radial-gradient(ellipse at center, #1f5c3a 0%, #143d28 72%);
      border: 1px solid #2e6a46;
      border-radius: 10px;
      --tile: min(7.4cqh, 3.15cqw);
      --tile-self: min(13cqh, 6.1cqw);
    }
    .seat { min-width: 0; min-height: 0; }
    .seat.self { grid-column: 2; grid-row: 3; }
    .seat.across { grid-column: 2; grid-row: 1; }
    .seat.left { grid-column: 1; grid-row: 2; }
    .seat.right { grid-column: 3; grid-row: 2; }
    .center { grid-column: 2; grid-row: 2; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 0.35rem; }
    .seat .orient { display: flex; align-items: center; justify-content: center; gap: 0.2rem; height: 100%; min-width: 0; }
    .seat.self .orient, .seat.across .orient { flex-direction: column; }
    .seat.left .orient { flex-direction: row; }
    .seat.right .orient { flex-direction: row-reverse; }
    .plate { order: 3; display: flex; flex-wrap: wrap; align-items: baseline; gap: 0.28rem; border-radius: 6px; padding: 0.12rem 0.4rem; max-width: 100%; }
    .seat.across .plate { order: 1; }
    .seat.self .plate { order: 3; cursor: default; }
    .seat.left .plate, .seat.right .plate { order: 1; writing-mode: vertical-rl; padding: 0.4rem 0.12rem; }
    .row-hand { order: 2; display: flex; align-items: flex-end; justify-content: center; gap: 0.25rem; min-width: 0; }
    .seat.left .row-hand, .seat.right .row-hand { flex-direction: column; align-items: center; }
    .river { order: 1; display: grid; grid-template-columns: repeat(6, auto); gap: 0.05rem; justify-content: center; }
    .seat.across .river { order: 3; }
    .seat.left .river, .seat.right .river {
      order: 3; grid-template-columns: none; grid-template-rows: repeat(6, auto); grid-auto-flow: column;
    }
    .wind { font-size: 0.85em; color: #e8c36a; font-weight: 700; }
    .name { font-size: 0.95em; font-weight: 600; }
    .score { font-size: 0.85em; color: #d7c4aa; }
    .flags { font-size: 0.8em; color: #e8c36a; }
    .plate { font-size: clamp(0.72rem, 2.3cqh, 1.15rem); }
    .melds, .closed { display: flex; flex-wrap: wrap; justify-content: center; align-items: flex-end; gap: 0.12em; }
    .seat.self .closed { flex-wrap: nowrap; }
    .seat.left .melds, .seat.right .melds, .seat.left .closed, .seat.right .closed { flex-direction: column; }
    .meld { display: inline-flex; gap: 0.04em; margin: 0 0.16em; padding: 0.08em; background: #0002; border-radius: 3px; }
    .drawn-gap { width: 0.45em; height: 0.45em; flex: 0 0 0.45em; }
    .dora { display: flex; align-items: center; gap: 0.35em; }
    .dora-label, .last-cap, .muted { font-size: clamp(0.7rem, 2cqh, 1rem); color: #c4b49a; }
    .last-act { display: flex; flex-direction: column; align-items: center; gap: 0.2em; }
    .tile {
      display: inline-flex; flex-direction: column; align-items: center; justify-content: center;
      width: calc(var(--tile) * 0.73); height: var(--tile); box-sizing: border-box;
      background: #f4efe4; border: 1px solid #c4b8a4; border-radius: 0.16em;
      font-size: calc(var(--tile) * 0.36); font-weight: 700; color: #1a1a1a; line-height: 1;
      box-shadow: 0 1px 0 #8a7a68;
    }
    .seat.self .closed .tile, .center .tile {
      width: calc(var(--tile-self) * 0.73); height: var(--tile-self);
      font-size: calc(var(--tile-self) * 0.36);
    }
    .tile .rank { font-size: 0.95em; }
    .tile .suit-mark { font-size: 0.7em; opacity: 0.9; }
    .tile.back {
      background: linear-gradient(180deg, #3a6ea5, #1e3f66); border-color: #142c48; color: transparent;
      background-size: auto;
    }
    .tile.man { color: #1a1a1a; }
    .tile.pin { color: #1d4f91; }
    .tile.sou { color: #1f7a3a; }
    .tile.aka, .tile.dragon-red { color: #c41e3a; }
    .tile.dragon-green { color: #1f7a3a; }
    .tile.dragon-white { color: #444; background: #f7f4ee; }
    .tile.called { transform: rotate(90deg); margin: 0 0.18em; }
    .tile.last { box-shadow: 0 0 0 2px #e8c36a; }
    .tile.drawn { outline: 1px dashed #d4a84b; }
    .seat.to-move .plate { box-shadow: 0 0 0 1px #d4a84b; }
    .seat.winner .plate { box-shadow: 0 0 0 1px #81c995; }
  `
  if (embed) {
    return `<!doctype html>
<html lang="zh-Hans">
<head>
  <meta charset="utf-8">
  <title>立直麻将</title>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <meta name="dsh-watch-aspect-ratio" content="${escapeHtml(aspect)}">
  <style>
    html, body { height: 100%; width: 100%; overflow: hidden; }
    .watch { height: 100%; }
    ${css}
  </style>
</head>
<body>
  ${table}
  ${script}
</body>
</html>`
  }
  return `<!doctype html>
<html lang="zh-Hans">
<head>
  <meta charset="utf-8">
  <title>观战 立直麻将 ${escapeHtml(matchId)}</title>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <meta name="dsh-watch-aspect-ratio" content="${escapeHtml(aspect)}">
  <style>
    ${css}
    body { margin: 1.1rem; }
    h1 { font-size: 1.15rem; font-weight: 600; margin: 0 0 0.35rem; }
    .meta { color: #aaa; margin: 0 0 0.8rem; font-size: 0.9rem; }
    a { color: #8cf; }
    .watch { height: min(36rem, 56vw); max-width: 64rem; }
    .note { color: #888; font-size: 0.85rem; margin-top: 1rem; max-width: 40rem; }
  </style>
</head>
<body>
  <h1>立直麻将观战 <span lang="en">Riichi kyoku</span></h1>
  <p class="meta">对局 <code id="id">${escapeHtml(matchId)}</code> · 只读 ·
    <a href="${escapeHtml(spectatorUrl)}">permalink</a></p>
  ${table}
  <p class="note">This page cannot submit moves. Agents play with a match ticket on <code>/v1/act</code>. Click a wind to switch first-person view. Roster scores are from the platform.</p>
  ${script}
</body>
</html>`
}
