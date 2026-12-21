(() => {
  const $ = (id) => document.getElementById(id);
  const socket = io({ reconnectionDelayMax: 3000 });
  const views = ['vJoin', 'vGroup', 'vWait', 'vDraw', 'vVote', 'vReveal', 'vFinal'];
  const show = (v) => views.forEach((x) => $(x).classList.toggle('hidden', x !== v));
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // 每個分頁一個身分（同一台電腦開兩個分頁測試也可以）
  const ss = sessionStorage;
  let joined = false;
  let state = null;
  let gallery = { round: 0, entries: [] };
  let clockOffset = 0;

  const params = new URLSearchParams(location.search);
  $('code').value = (params.get('r') || ss.getItem('dy_room') || '').toUpperCase();
  $('name').value = localStorage.getItem('dy_name') || '';

  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.remove('hidden');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.add('hidden'), 2600);
  }

  // ───── 加入 ─────
  function join(silent) {
    const code = $('code').value.trim().toUpperCase();
    const name = $('name').value.trim();
    if (!silent && (!code || !name)) { $('joinErr').textContent = '代碼和暱稱都要填喔'; return; }
    $('joinBtn').disabled = true;
    socket.emit('player:join', { code, name, playerId: ss.getItem('dy_pid') }, (res) => {
      $('joinBtn').disabled = false;
      if (!res || !res.ok) {
        joined = false;
        if (!silent) $('joinErr').textContent = (res && res.error) || '加入失敗';
        show('vJoin');
        return;
      }
      joined = true;
      ss.setItem('dy_pid', res.playerId);
      ss.setItem('dy_room', res.code);
      localStorage.setItem('dy_name', res.name);
      $('joinErr').textContent = '';
    });
  }
  $('joinBtn').onclick = () => join(false);
  $('name').addEventListener('keydown', (e) => e.key === 'Enter' && join(false));

  socket.on('connect', () => {
    if (ss.getItem('dy_pid') && ss.getItem('dy_room')) {
      $('code').value = $('code').value || ss.getItem('dy_room');
      join(true);
    } else if (!joined) show('vJoin');
  });
  socket.on('kicked', () => {
    ss.removeItem('dy_pid');
    joined = false;
    state = null;
    show('vJoin');
    $('joinErr').textContent = '你被主持人請出攤位了';
  });
  socket.on('gallery', (g) => { gallery = g; if (state) render(); });
  socket.on('forceSubmit', () => submitDrawing());
  socket.on('state', (s) => {
    clockOffset = s.serverNow - Date.now();
    const prev = state;
    state = s;
    if (prev && prev.round !== s.round) resetCanvasForRound();
    render();
  });

  // ───── 共用 ─────
  const groupOf = (id) => state.groups.find((g) => g.id === id);
  const gChip = (g) => g ? `<span class="chip"><span class="dot" style="background:${g.color}"></span>${esc(g.name)}</span>` : '';

  function renderMe() {
    $('meBox').classList.remove('hidden');
    $('meName').textContent = state.me.name;
    const g = groupOf(state.me.group);
    $('meGroup').innerHTML = g ? `<span style="color:${g.color}">${esc(g.name)}</span>` : '尚未選組';
  }

  function render() {
    if (!state || !joined) return;
    renderMe();
    const s = state;
    if (!s.me.group) return renderGroupPick();
    switch (s.phase) {
      case 'lobby': return renderGroupPick();
      case 'drawing': return s.amDrawer ? renderDraw() : renderAudienceWait();
      case 'voting': return renderVote();
      case 'reveal': return renderReveal();
      case 'final': return renderFinal();
    }
  }

  // ───── 選組 ─────
  function renderGroupPick() {
    const s = state;
    const locked = s.phase !== 'lobby' && !!s.me.group;
    $('groupTitle').textContent = s.me.group ? '你已經選好組了' : '選一組加入';
    $('groupSub').textContent = s.phase === 'lobby'
      ? '每回合每組派一個人上場畫，組員會輪流上。開始前都可以換組。'
      : '遊戲進行中，選好組之後下一回合就會排你上場。';
    $('groupGrid').innerHTML = s.groups.map((g) => {
      const mine = g.id === s.me.group;
      return `<button class="gbtn ${mine ? 'mine' : ''}" data-g="${g.id}" style="border-left:8px solid ${g.color}" ${locked ? 'disabled' : ''}>
        <div class="gname">${esc(g.name)}</div>
        <div class="gcount">${g.count} 人</div>
        ${mine ? `<div class="mates">${g.names.map((n) => `<span class="chip">${esc(n)}</span>`).join('')}</div>` : ''}
      </button>`;
    }).join('');
    $('groupGrid').querySelectorAll('.gbtn').forEach((b) => (b.onclick = () => socket.emit('player:group', +b.dataset.g)));
    show('vGroup');
  }

  // ───── 觀眾等待 ─────
  function renderAudienceWait() {
    const s = state;
    $('waitTitle').innerHTML = `第 ${s.round} 回合　題目：<span style="color:var(--yellow)">${esc(s.prompt)}</span>`;
    $('waitSub').textContent = '這回合你在觀眾席。畫家們正在作畫，等一下所有作品會一起登場，不會告訴你是哪一組畫的。';
    const p = s.progress || { done: 0, total: 0 };
    $('waitExtra').innerHTML = `<div class="chip" style="font-size:18px;padding:8px 16px">已交稿 ${p.done} / ${p.total}</div><div class="timer" id="waitTimer" style="font-size:40px;margin-top:12px">--</div>`;
    show('vWait');
  }

  // ───── 畫畫 ─────
  const COLORS = ['#1b1b1b', '#ffffff', '#e5383b', '#ff8c42', '#ffd23f', '#3ddc97', '#2a9df4', '#7b4fd6', '#ff8fab', '#8b5a2b'];
  const SIZES = [4, 9, 18, 34];
  const pad = $('pad');
  const ctx = pad.getContext('2d');
  let strokes = [];
  let current = null;
  let color = COLORS[0];
  let size = SIZES[1];
  let submittedLocal = false;
  let canvasRound = null;

  $('swatches').innerHTML = COLORS.map((c, i) => `<button class="sw ${i === 0 ? 'on' : ''}" data-c="${c}" style="background:${c}" aria-label="顏色"></button>`).join('');
  $('swatches').querySelectorAll('.sw').forEach((b) => (b.onclick = () => {
    color = b.dataset.c;
    $('swatches').querySelectorAll('.sw').forEach((x) => x.classList.toggle('on', x === b));
  }));
  $('sizes').insertAdjacentHTML('afterbegin', SIZES.map((z, i) => `<button class="sz ${i === 1 ? 'on' : ''}" data-z="${z}"><i style="width:${Math.max(4, z * 0.7)}px;height:${Math.max(4, z * 0.7)}px"></i></button>`).join(''));
  $('sizes').querySelectorAll('.sz').forEach((b) => (b.onclick = () => {
    size = +b.dataset.z;
    $('sizes').querySelectorAll('.sz').forEach((x) => x.classList.toggle('on', x === b));
  }));

  const storeKey = () => `dy_strokes_${state && state.code}_${state && state.round}`;
  function saveStrokes() { try { ss.setItem(storeKey(), JSON.stringify(strokes)); } catch (e) {} }
  function loadStrokes() { try { strokes = JSON.parse(ss.getItem(storeKey()) || '[]'); } catch (e) { strokes = []; } }

  function drawStroke(st) {
    ctx.strokeStyle = st.c;
    ctx.fillStyle = st.c;
    ctx.lineWidth = st.s;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const p = st.p;
    if (p.length === 1) {
      ctx.beginPath();
      ctx.arc(p[0][0], p[0][1], st.s / 2, 0, Math.PI * 2);
      ctx.fill();
      return;
    }
    ctx.beginPath();
    ctx.moveTo(p[0][0], p[0][1]);
    for (let i = 1; i < p.length - 1; i++) {
      const mx = (p[i][0] + p[i + 1][0]) / 2, my = (p[i][1] + p[i + 1][1]) / 2;
      ctx.quadraticCurveTo(p[i][0], p[i][1], mx, my);
    }
    ctx.lineTo(p[p.length - 1][0], p[p.length - 1][1]);
    ctx.stroke();
  }
  function redraw() {
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, pad.width, pad.height);
    strokes.forEach(drawStroke);
  }
  function pos(e) {
    const r = pad.getBoundingClientRect();
    return [Math.round(((e.clientX - r.left) * pad.width / r.width) * 10) / 10, Math.round(((e.clientY - r.top) * pad.height / r.height) * 10) / 10];
  }
  pad.addEventListener('pointerdown', (e) => {
    if (submittedLocal) return;
    e.preventDefault();
    pad.setPointerCapture(e.pointerId);
    current = { c: color, s: size, p: [pos(e)] };
    strokes.push(current);
    drawStroke(current);
  });
  pad.addEventListener('pointermove', (e) => {
    if (!current) return;
    const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    for (const ev of evs) {
      const last = current.p[current.p.length - 1];
      const pt = pos(ev);
      if (Math.abs(pt[0] - last[0]) + Math.abs(pt[1] - last[1]) < 1.5) continue;
      current.p.push(pt);
      ctx.strokeStyle = current.c;
      ctx.lineWidth = current.s;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(last[0], last[1]);
      ctx.lineTo(pt[0], pt[1]);
      ctx.stroke();
    }
  });
  const endStroke = () => { if (current) { current = null; redraw(); saveStrokes(); } };
  pad.addEventListener('pointerup', endStroke);
  pad.addEventListener('pointercancel', endStroke);

  $('undoBtn').onclick = () => { if (submittedLocal) return; strokes.pop(); redraw(); saveStrokes(); };
  $('clearBtn').onclick = () => { if (submittedLocal || !strokes.length) return; if (confirm('確定要全部清掉嗎？')) { strokes = []; redraw(); saveStrokes(); } };

  function resetCanvasForRound() {
    submittedLocal = false;
    canvasRound = null;
  }

  function submitDrawing() {
    if (!state || !state.amDrawer || submittedLocal || state.submitted) return;
    submittedLocal = true;
    current = null;
    redraw();
    socket.emit('player:submit', pad.toDataURL('image/jpeg', 0.82));
    $('canvasWrap').classList.add('locked');
    $('submitBtn').disabled = true;
  }
  $('submitBtn').onclick = () => {
    if (!strokes.length && !confirm('還是一張白紙耶，確定交稿？')) return;
    submitDrawing();
  };

  function renderDraw() {
    const s = state;
    if (canvasRound !== s.round) {
      canvasRound = s.round;
      submittedLocal = s.submitted;
      loadStrokes();
      redraw();
    }
    if (s.submitted) submittedLocal = true;
    $('drawPrompt').textContent = s.prompt;
    $('canvasWrap').classList.toggle('locked', submittedLocal);
    $('submitBtn').disabled = submittedLocal;
    $('submitBtn').textContent = submittedLocal ? '已交稿，等其他畫家…' : '交稿！';
    show('vDraw');
  }

  // ───── 投票 ─────
  function renderVote() {
    const s = state;
    $('votePrompt').textContent = `題目：${s.prompt}`;
    if (gallery.round !== s.round) { $('voteGrid').innerHTML = '<p class="sub">作品載入中…</p>'; show('vVote'); return; }
    $('voteHint').textContent = s.canVote ? '作者是誰、哪一組，投完才揭曉。投完還可以改票！' : '這回合沒有別人的作品可以投，看大螢幕吧！';
    $('voteGrid').innerHTML = gallery.entries.map((e) => {
      const own = e.id === s.myEntryId;
      const picked = e.id === s.myVote;
      return `<button class="vcard ${own ? 'own' : ''} ${picked ? 'picked' : ''}" data-id="${e.id}" ${own ? 'disabled' : ''}>
        <img src="${e.image}" alt="作品${esc(e.label)}"><span class="label-badge">${esc(e.label)}</span></button>`;
    }).join('');
    $('voteGrid').querySelectorAll('.vcard:not(.own)').forEach((b) => (b.onclick = () => {
      socket.emit('player:vote', b.dataset.id);
      $('voteGrid').querySelectorAll('.vcard').forEach((x) => x.classList.toggle('picked', x === b));
      if (navigator.vibrate) navigator.vibrate(20);
    }));
    show('vVote');
  }

  // ───── 揭曉 ─────
  function scoreRows(target) {
    const s = state;
    const sorted = [...s.groups].filter((g) => g.count > 0 || g.score > 0).sort((a, b) => b.score - a.score);
    $(target).innerHTML = sorted.map((g, i) => `<div class="score-row ${g.id === s.me.group ? 'mine' : ''}">
      <span class="rank">${i + 1}</span><span class="dot" style="background:${g.color}"></span>${esc(g.name)}<span class="pts">${g.score} 分</span></div>`).join('');
    return sorted;
  }

  function renderReveal() {
    const s = state;
    $('revealTitle').textContent = `第 ${s.round} 回合揭曉！`;
    $('revealPrompt').textContent = `題目：${s.prompt}`;
    const imgOf = (id) => (gallery.entries.find((e) => e.id === id) || {}).image || '';
    if (!s.results || s.results.empty) {
      $('resList').innerHTML = '<p class="sub">這回合沒有人交稿 😅</p>';
    } else {
      $('resList').innerHTML = s.results.entries.map((r) => {
        const g = groupOf(r.groupId) || {};
        return `<div class="res ${r.groupId === s.me.group ? 'mine-group' : ''}" style="border-left-color:${g.color}">
          <img src="${imgOf(r.id)}" alt="">
          <div class="who">${r.winner ? '👑 ' : ''}${esc(r.label)}・${esc(g.name)}<small>畫家：${esc(r.artist)}</small></div>
          <div class="v">${r.votes} 票<small>+${r.points}</small></div></div>`;
      }).join('');
    }
    scoreRows('scoreList');
    show('vReveal');
  }

  function renderFinal() {
    const sorted = scoreRows('finalList');
    const top = sorted[0];
    const mine = state.me.group;
    $('finalTitle').innerHTML = top
      ? (top.id === mine ? '你們這組是夜市之王！🎉' : `冠軍：${esc(top.name)}`)
      : '遊戲結束';
    show('vFinal');
  }

  // ───── 倒數 ─────
  setInterval(() => {
    if (!state || !state.deadline) return;
    const left = Math.max(0, Math.ceil((state.deadline - (Date.now() + clockOffset)) / 1000));
    const el = state.phase === 'drawing' ? (state.amDrawer ? $('drawTimer') : $('waitTimer')) : state.phase === 'voting' ? $('voteTimer') : null;
    if (el) {
      el.textContent = left;
      el.classList.toggle('urgent', left <= 10);
    }
    // 時間到自動交稿
    if (state.phase === 'drawing' && state.amDrawer && !submittedLocal && state.deadline - (Date.now() + clockOffset) < 400) submitDrawing();
  }, 200);

  show('vJoin');
})();
