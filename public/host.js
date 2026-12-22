(() => {
  const $ = (id) => document.getElementById(id);
  const socket = io({ reconnectionDelayMax: 3000 });
  const stage = $('stage');
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  let state = null;
  let gallery = { round: 0, entries: [] };
  let clockOffset = 0;
  let renderedKey = '';
  let joinUrl = location.origin;
  let altUrls = [];

  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.remove('hidden');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.add('hidden'), 3000);
  }

  // 在 localhost 開主持畫面時，手機要用區網 IP 連進來
  fetch('/api/info').then((r) => r.json()).then((info) => {
    const local = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(location.hostname);
    if (local && info.lanUrls.length) {
      joinUrl = info.lanUrls[0];
      altUrls = info.lanUrls.slice(1);
    }
    renderedKey = '';
    render();
  }).catch(() => {});

  // ───── 連線／房間 ─────
  function createRoom() {
    socket.emit('host:create', null, (res) => {
      localStorage.setItem('dy_host', JSON.stringify({ code: res.code, token: res.token }));
    });
  }
  socket.on('connect', () => {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem('dy_host') || 'null'); } catch (e) {}
    if (saved) {
      socket.emit('host:resume', saved, (res) => { if (!res || !res.ok) createRoom(); });
    } else createRoom();
  });
  socket.on('toast', toast);
  socket.on('gallery', (g) => { gallery = g; renderedKey = ''; render(); });
  socket.on('state', (s) => {
    clockOffset = s.serverNow - Date.now();
    state = s;
    render();
  });

  const groupOf = (id) => state.groups.find((g) => g.id === id) || {};
  const playerUrl = () => `${joinUrl}/?r=${state.code}`;

  // ───── 主渲染 ─────
  function render() {
    if (!state) return;
    $('barCode').classList.toggle('hidden', state.phase === 'lobby');
    $('barCodeVal').textContent = state.code;
    // 結構只在換階段時重建；分組名單、進度等小東西每次更新
    const key = `${state.phase}|${state.round}|${gallery.round}`;
    if (key !== renderedKey) {
      renderedKey = key;
      stage.classList.toggle('drawing-reveal', state.phase === 'drawing');
      ({ lobby: buildLobby, choosing: buildChoosing, drawing: buildDrawing, voting: buildVoting, reveal: buildReveal, final: buildFinal })[state.phase]();
    }
    ({ lobby: updateLobby, choosing: updateChoosing, drawing: updateDrawing, voting: updateVoting, reveal: () => {}, final: () => {} })[state.phase]();
  }

  // ───── 大廳 ─────
  function buildLobby() {
    const st = state.settings;
    const opt = (vals, cur, unit) => vals.map((v) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${v}${unit}</option>`).join('');
    stage.innerHTML = `
      <div class="lobby">
        <div class="panel joinbox">
          <div style="font-weight:800">手機掃描加入</div>
          <img id="qr" alt="QR code">
          <div class="url" id="joinUrl"></div>
          <div>房間代碼</div>
          <div class="code">${esc(state.code)}</div>
          <div class="alt" id="altUrls"></div>
          <div class="count" id="count"></div>
        </div>
        <div class="lobby-right">
          <div class="gcols" id="gcols"></div>
          <div class="unassigned" id="unassigned"></div>
          <div class="panel settings">
            <label>組數<select id="sGroups">${opt([2, 3, 4, 5, 6, 7, 8], st.groupCount, ' 組')}</select></label>
            <label>回合數<div style="padding:9px 2px;color:var(--ink);font-weight:800">固定 6 回合</div></label>
            <label>作畫時間<select id="sDraw">${opt([45, 60, 90, 120, 150, 180], st.drawTime, ' 秒')}</select></label>
            <label>投票時間<select id="sVote">${opt([20, 30, 40, 60, 90], st.voteTime, ' 秒')}</select></label>
            <label class="grow">自訂題目（一行一題，會先出）<textarea id="sCustom" placeholder="例如：老闆的新髮型">${esc(st.customPrompts.join('\n'))}</textarea></label>
            <button class="btn yellow" id="startBtn">開始遊戲 ▶</button>
          </div>
        </div>
      </div>`;
    const send = () => socket.emit('host:settings', {
      groupCount: +$('sGroups').value, drawTime: +$('sDraw').value, voteTime: +$('sVote').value,
      customPrompts: $('sCustom').value.split('\n')
    });
    ['sGroups', 'sDraw', 'sVote'].forEach((id) => ($(id).onchange = send));
    $('sCustom').onchange = send;
    $('startBtn').onclick = () => { send(); setTimeout(() => socket.emit('host:start'), 150); };
  }

  function updateLobby() {
    $('qr').src = `/api/qr?text=${encodeURIComponent(playerUrl())}`;
    $('joinUrl').textContent = joinUrl.replace(/^https?:\/\//, '');
    $('altUrls').textContent = altUrls.length ? `連不上的話試試：${altUrls.map((u) => u.replace(/^https?:\/\//, '')).join('、')}` : '';
    const assigned = state.groups.reduce((n, g) => n + g.members.length, 0);
    $('count').textContent = `${state.playerCount} / ${state.maxPlayers} 人已進場（已選組 ${assigned} 人）`;
    const cols = state.groups.length <= 4 ? state.groups.length : 4;
    $('gcols').style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
    $('gcols').innerHTML = state.groups.map((g) => `
      <div class="gcol" style="border-top-color:${g.color}">
        <h3>${esc(g.name)}<small>${g.members.length} 人</small></h3>
        <div class="names">${g.members.map((m) => `<span class="chip ${m.connected ? '' : 'off'}" data-kick="${m.id}" title="點一下請出場">${esc(m.name)}</span>`).join('')}</div>
      </div>`).join('');
    $('unassigned').textContent = state.unassigned.length ? `還沒選組：${state.unassigned.map((p) => p.name).join('、')}` : '';
    stage.querySelectorAll('[data-kick]').forEach((el) => (el.onclick = () => {
      if (confirm(`要把「${el.textContent}」請出場嗎？`)) socket.emit('host:kick', el.dataset.kick);
    }));
    const filled = state.groups.filter((g) => g.members.some((m) => m.connected)).length;
    $('startBtn').disabled = filled < 2;
    $('startBtn').title = filled < 2 ? '至少要 2 組有人' : '';
  }

  // ───── 選畫家 ─────
  function buildChoosing() {
    stage.innerHTML = `
      <div class="headline">
        <div class="round">第 ${state.round} / ${state.totalRounds} 回合</div>
        <div class="prompt"><small>各組請派出畫家</small>題目：？？？<span class="secret">畫家都就位、按下開始才公布</span></div>
      </div>
      <div class="choose-intro">每組由<b>想畫的人</b>在手機上按「我要畫這回合」並確認，選好的組會亮燈。<br>大螢幕不會顯示是誰，投票揭曉時才公布。</div>
      <div class="pickgrid" id="pickgrid"></div>
      <div class="footer"><div class="info" id="pickInfo"></div><div class="spacer"></div>
        <button class="btn ghost small" id="forceBtn">沒選好的組這回合跳過</button>
        <button class="btn yellow" id="beginBtn">開始作畫 ▶</button></div>`;
    $('beginBtn').onclick = () => socket.emit('host:begin', false);
    $('forceBtn').onclick = () => {
      const left = state.groups.filter((g) => g.active && !g.picked).map((g) => g.name);
      if (confirm(`${left.join('、')} 還沒選好，這回合不參加。確定開始？`)) socket.emit('host:begin', true);
    };
  }
  function updateChoosing() {
    const p = state.progress || { done: 0, total: 0 };
    const shown = state.groups.filter((g) => g.active || g.picked);
    $('pickgrid').style.gridTemplateColumns = `repeat(${Math.min(4, Math.max(1, shown.length))}, 1fr)`;
    $('pickgrid').innerHTML = shown.map((g) => `
      <div class="pickcard ${g.picked ? 'ready' : ''}" style="--gc:${g.color}">
        <div class="pk-name">${esc(g.name)}</div>
        <div class="pk-state">${g.picked ? '✔ 畫家已就位' : '等待組員自願…'}</div>
      </div>`).join('') || '<div class="count">目前沒有組別有人在線</div>';
    $('pickInfo').textContent = `已選好 ${p.done} / ${p.total} 組`;
    $('beginBtn').disabled = !(p.total > 0 && p.done === p.total);
    $('forceBtn').classList.toggle('hidden', !(p.done > 0 && p.done < p.total));
  }

  // ───── 作畫中 ─────
  const headline = (label) => `
    <div class="headline">
      <div class="round">第 ${state.round} / ${state.totalRounds} 回合</div>
      <div class="prompt"><small>${label}</small>${esc(state.prompt)}</div>
      <div class="timer" id="timer">--</div>
    </div>`;

  const TIPS = ['觀眾請不要偷看畫家的手機 👀', '這回合是誰在畫？投完票才知道。', '每組每回合只派一位畫家，由組員自己決定。', '畫得醜沒關係，好笑最重要。'];
  function buildDrawing() {
    stage.innerHTML = `${headline('題目公布！')}
      <div class="drawing-stage">
        <div class="lanterns" id="lanterns"></div>
        <div class="msg" id="drawMsg"></div>
        <div class="tip">${TIPS[(state.round - 1) % TIPS.length]}</div>
      </div>
      <div class="footer"><div class="spacer"></div>
        <button class="btn ghost small" id="finalBtn">直接結算</button>
        <button class="btn" id="skipBtn">時間到！收稿</button></div>`;
    $('skipBtn').onclick = () => socket.emit('host:skip');
    $('finalBtn').onclick = () => confirm('直接跳到最終結果？') && socket.emit('host:final');
  }
  function updateDrawing() {
    const p = state.progress || { done: 0, total: 0 };
    // 燈籠只代表「幾張交了」，不對應任何一組
    $('lanterns').innerHTML = Array.from({ length: p.total }, (_, i) => `<div class="lan ${i < p.done ? 'on' : ''}"></div>`).join('');
    $('drawMsg').textContent = `${p.total} 位畫家作畫中・已交稿 ${p.done} 張`;
  }

  // ───── 作品牆／投票 ─────
  function galleryHtml(withResults) {
    const n = gallery.entries.length;
    const cols = n <= 4 ? n : Math.ceil(n / 2);
    const byId = {};
    if (withResults && state.results) state.results.entries.forEach((r) => (byId[r.id] = r));
    // 揭曉時：票數少的先翻，最高票最後出場
    const order = withResults ? [...gallery.entries].sort((a, b) => (byId[a.id]?.votes ?? 0) - (byId[b.id]?.votes ?? 0)) : [];
    return `<div class="gallery" style="grid-template-columns:repeat(${cols},1fr)">${gallery.entries.map((e, i) => {
      const r = byId[e.id];
      let extra = '';
      let cls = '';
      if (r) {
        const g = groupOf(r.groupId);
        const delay = 0.6 + order.findIndex((x) => x.id === e.id) * 0.7;
        cls = r.winner ? 'winner' : '';
        extra = `<div class="tag" style="background:${g.color};animation-delay:${delay}s">
            <span>${esc(g.name)}<div class="artist">${esc(r.artist)}</div></span>
            <span class="votes">${r.votes} 票</span></div>
          ${r.winner ? `<div class="crown" style="animation-delay:${delay + 0.3}s">👑</div>` : ''}`;
      }
      return `<div class="card ${cls}" style="animation-delay:${i * 0.08}s${r ? `;border-color:${groupOf(r.groupId).color}` : ''}">
        <img src="${e.image}" alt=""><span class="label-badge">${esc(e.label)}</span>${extra}</div>`;
    }).join('')}</div>`;
  }

  function buildVoting() {
    stage.innerHTML = `${headline('用手機投你最喜歡的一張')}
      ${gallery.round === state.round ? galleryHtml(false) : '<div class="drawing-stage"><div class="msg">作品載入中…</div></div>'}
      <div class="footer"><div class="info" id="voteInfo"></div><div class="spacer"></div>
        <button class="btn" id="skipBtn">停止投票，揭曉！</button></div>`;
    $('skipBtn').onclick = () => socket.emit('host:skip');
  }
  function updateVoting() {
    const p = state.progress || { done: 0, total: 0 };
    $('voteInfo').textContent = `已投票 ${p.done} / ${p.total} 人　・作者與組別投完才公布`;
  }

  // ───── 揭曉 ─────
  function buildReveal() {
    const last = state.round >= state.totalRounds;
    const plus = {};
    (state.results?.entries || []).forEach((r) => (plus[r.groupId] = (plus[r.groupId] || 0) + r.points));
    const board = [...state.groups].filter((g) => g.members.length || g.score).sort((a, b) => b.score - a.score);
    stage.innerHTML = `
      <div class="headline"><div class="round">第 ${state.round} / ${state.totalRounds} 回合</div>
        <div class="prompt"><small>揭曉！</small>${esc(state.prompt)}</div></div>
      <div class="reveal-wrap">
        ${state.results?.empty || gallery.round !== state.round ? '<div class="drawing-stage"><div class="msg">這回合沒有作品 😅</div></div>' : galleryHtml(true)}
        <div class="panel board"><h3>各組總分</h3>${board.map((g) => `
          <div class="brow" style="border-left-color:${g.color}">${esc(g.name)}
            ${plus[g.id] ? `<span class="plus">+${plus[g.id]}</span>` : ''}<span class="pts">${g.score}</span></div>`).join('')}</div>
      </div>
      <div class="footer"><div class="info" style="color:var(--muted)">每票 100 分・本回合最高票再加 300</div><div class="spacer"></div>
        ${last ? '' : '<button class="btn ghost small" id="finalBtn">直接結算</button>'}
        <button class="btn yellow" id="nextBtn">${last ? '看最終結果 🏆' : '下一回合 ▶'}</button></div>`;
    $('nextBtn').onclick = () => socket.emit('host:next');
    if ($('finalBtn')) $('finalBtn').onclick = () => confirm('直接跳到最終結果？') && socket.emit('host:final');
  }

  // ───── 終局 ─────
  function buildFinal() {
    const board = [...state.groups].filter((g) => g.members.length || g.score).sort((a, b) => b.score - a.score);
    const heights = [260, 190, 140];
    const podOrder = [1, 0, 2].filter((i) => board[i]);
    stage.innerHTML = `
      <div class="final">
        <div style="display:flex;flex-direction:column;gap:18px;min-height:0">
          <div class="logo" style="font-size:54px;text-align:center">${board[0] ? `${esc(board[0].name)} 奪冠！` : '遊戲結束'}</div>
          <div class="podium">${podOrder.map((i) => `
            <div class="pod"><div class="nm">${esc(board[i].name)}</div><div class="sc">${board[i].score} 分</div>
              <div class="block" style="height:${heights[i]}px;background:${board[i].color}">${i + 1}</div></div>`).join('')}</div>
          <div class="board" style="overflow:auto">${board.slice(3).map((g, i) => `
            <div class="brow" style="border-left-color:${g.color}">${i + 4}. ${esc(g.name)}<span class="pts">${g.score}</span></div>`).join('')}</div>
        </div>
        <div style="display:flex;flex-direction:column;gap:12px;min-height:0">
          <h2 style="margin:0">本場最高票作品</h2>
          <div class="hl">${(state.highlights || []).map((h) => {
            const g = groupOf(h.groupId);
            return `<figure style="border:5px solid ${g.color}"><img src="${h.image}" alt=""><figcaption>第${h.round}回「${esc(h.prompt)}」・${esc(h.artist)}（${esc(g.name)}）${h.votes} 票</figcaption></figure>`;
          }).join('') || '<p class="count">沒有得票作品</p>'}</div>
          <div class="footer"><div class="spacer"></div>
            <button class="btn ghost" id="lobbyBtn">回大廳（可換組）</button>
            <button class="btn yellow" id="againBtn">同組再來一場 ▶</button></div>
        </div>
      </div>`;
    $('lobbyBtn').onclick = () => socket.emit('host:lobby');
    $('againBtn').onclick = () => socket.emit('host:start');
  }

  // ───── 倒數 ─────
  setInterval(() => {
    const el = $('timer');
    if (!el || !state || !state.deadline) return;
    const left = Math.max(0, Math.ceil((state.deadline - (Date.now() + clockOffset)) / 1000));
    el.textContent = left;
    el.classList.toggle('urgent', left <= 10);
  }, 200);
})();
