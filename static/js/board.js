import { socket, state, Chess, PIECES_BASE, PAWN_FRONT_ABILITY_LEVEL, JUMP_ABILITY_LEVEL } from './state.js';
import {
  showTopToast, showEnPassantToast,
  setPlayerCard, hidePlayerCards, highlightActiveTurn,
  showPromotionPicker, hidePromotionPicker,
  showEndModal, hideEndModal,
  showFindModal, hideFindModal, isFindModalOpen, renderWaitingList,
  isEndModalOpen,
  hideDrawPrompt, showDrawPrompt,
  setGameControlsEnabled, setFindBtnEnabled,
  markDrawOffered, resetDrawButton,
  setRematchStatus, setRematchButton,
} from './ui.js';
import {
  renderSetup, renderStats, refreshPreviewPieces, showSetup, showStats,
} from './setup.js';

function describeGameMode(fairGame = false, unrated = false) {
  if (fairGame && unrated) return 'fair-unrated';
  if (fairGame) return 'fair';
  if (unrated) return 'unrated';
  return 'regular';
}

function clearMoveHighlights() {
  document.querySelectorAll('#board .square-55d63').forEach(sq => {
    sq.classList.remove('highlight-move', 'highlight-capture', 'highlight-jump');
  });
}

function clearAbilityButtons() {
  document.querySelectorAll('#board .pawn-ability-btn').forEach(btn => btn.remove());
}

let abilityButtonsQueued = false;

function queueAbilityButtonsRender() {
  if (abilityButtonsQueued) return;
  abilityButtonsQueued = true;
  requestAnimationFrame(() => {
    abilityButtonsQueued = false;
    renderAbilityButtons();
  });
}

// Mirrors the server's jump-check rule: a ready lvl 25+ enemy bishop/rook
// aiming at the king through blockers counts as check.
function jumpThreatIn(sim, defenderColor) {
  let kingSq = null;
  for (const [sq, p] of Object.entries(sim)) {
    if (p && p.type === 'k' && p.color === defenderColor) { kingSq = sq; break; }
  }
  if (!kingSq) return false;
  const attackerCycle = state.turnCycle + (defenderColor === 'w' ? 0 : 1);
  const kx = kingSq.charCodeAt(0) - 97, ky = parseInt(kingSq[1], 10) - 1;
  for (const [sq, p] of Object.entries(sim)) {
    if (!p || p.color === defenderColor || (p.type !== 'b' && p.type !== 'r')) continue;
    if ((p.level || 1) < JUMP_ABILITY_LEVEL || (p.ability_ready_on_cycle || 0) > attackerCycle) continue;
    const x = sq.charCodeAt(0) - 97, y = parseInt(sq[1], 10) - 1;
    const dx = kx - x, dy = ky - y;
    if (dx === 0 && dy === 0) continue;
    if (p.type === 'b' ? Math.abs(dx) !== Math.abs(dy) : (dx !== 0 && dy !== 0)) continue;
    const sx = Math.sign(dx), sy = Math.sign(dy);
    let cx = x + sx, cy = y + sy;
    while (cx !== kx || cy !== ky) {
      if (sim[String.fromCharCode(97 + cx) + (cy + 1)]) return true;
      cx += sx; cy += sy;
    }
  }
  return false;
}

// kind: 'move' | 'jump' | 'pawn'. True if the mover's king would be in jump-check afterwards.
function leavesJumpCheck(source, target, kind = 'move') {
  const mover = state.currentPieces[source];
  if (!mover) return false;
  const sim = { ...state.currentPieces };
  if (kind === 'pawn') {
    const t = sim[target];
    if (t && mover.dmg >= t.hp) delete sim[target];
  } else {
    if (kind === 'move') {
      if (mover.type === 'p' && source[0] !== target[0] && !sim[target]) delete sim[target[0] + source[1]];
      if (mover.type === 'k' && Math.abs(target.charCodeAt(0) - source.charCodeAt(0)) === 2) {
        const kingside = target[0] > source[0];
        const rf = (kingside ? 'h' : 'a') + source[1], rt = (kingside ? 'f' : 'd') + source[1];
        if (sim[rf]) { sim[rt] = sim[rf]; delete sim[rf]; }
      }
    }
    delete sim[source];
    sim[target] = mover;
  }
  return jumpThreatIn(sim, mover.color);
}

function showMoveHighlights(source) {
  clearMoveHighlights();
  const moves = state.chess.moves({ square: source, verbose: true });
  const seen = new Set();
  moves.forEach(m => {
    if (seen.has(m.to)) return;
    if (leavesJumpCheck(source, m.to)) return;
    seen.add(m.to);
    const sq = document.querySelector('#board .square-' + m.to);
    if (!sq) return;
    sq.classList.add(m.captured ? 'highlight-capture' : 'highlight-move');
  });
  // King-attack: enemy king on a square the piece can geometrically reach
  // is a legal move in this variant even though chess.js omits it.
  const mover = state.currentPieces[source];
  if (!mover) return;
  Object.keys(state.currentPieces).forEach(sq => {
    if (!canJumpAbility(source, sq)) return;
    if (leavesJumpCheck(source, sq, 'jump')) return;
    const el = document.querySelector('#board .square-' + sq);
    if (el) el.classList.add('highlight-jump');
  });
  Object.entries(state.currentPieces).forEach(([sq, p]) => {
    if (seen.has(sq)) return;
    if (!p || p.type !== 'k' || p.color === mover.color) return;
    if (canReachForAttack(source, sq, mover.type, mover.color)) {
      const el = document.querySelector('#board .square-' + sq);
      if (el) el.classList.add('highlight-capture');
    }
  });
}

function canReachForAttack(from, to, type, color) {
  const fx = from.charCodeAt(0) - 97, fy = parseInt(from[1], 10) - 1;
  const tx = to.charCodeAt(0) - 97, ty = parseInt(to[1], 10) - 1;
  const dx = tx - fx, dy = ty - fy;
  const adx = Math.abs(dx), ady = Math.abs(dy);
  const pathClear = () => {
    const sx = Math.sign(dx), sy = Math.sign(dy);
    let x = fx + sx, y = fy + sy;
    while (x !== tx || y !== ty) {
      const sq = String.fromCharCode(97 + x) + (y + 1);
      if (state.currentPieces[sq]) return false;
      x += sx; y += sy;
    }
    return true;
  };
  switch (type) {
    case 'p': {
      const dir = color === 'w' ? 1 : -1;
      return dy === dir && adx === 1;
    }
    case 'n': return (adx === 1 && ady === 2) || (adx === 2 && ady === 1);
    case 'k': return adx <= 1 && ady <= 1 && (adx + ady) > 0;
    case 'b': return adx === ady && adx > 0 && pathClear();
    case 'r': return (dx === 0 || dy === 0) && (adx + ady) > 0 && pathClear();
    case 'q': return ((adx === ady) || (dx === 0 || dy === 0)) && (adx + ady) > 0 && pathClear();
  }
  return false;
}

// Level 25+ bishop/rook: capture over blockers. Server re-validates (incl. own-king safety).
function canJumpAbility(source, target) {
  if (!canJumpGeometry(source, target)) return false;
  return !leavesJumpCheck(source, target, 'jump');
}

function canJumpGeometry(source, target) {
  const mover = state.currentPieces[source];
  const tgt = state.currentPieces[target];
  if (!mover || !tgt || tgt.color === mover.color) return false;
  if ((mover.type !== 'b' && mover.type !== 'r') || (mover.level || 1) < JUMP_ABILITY_LEVEL) return false;
  if ((mover.ability_ready_on_cycle || 0) > state.turnCycle) return false;
  const dx = target.charCodeAt(0) - source.charCodeAt(0);
  const dy = parseInt(target[1], 10) - parseInt(source[1], 10);
  if (mover.type === 'b' ? Math.abs(dx) !== Math.abs(dy) : (dx !== 0 && dy !== 0)) return false;
  if (dx === 0 && dy === 0) return false;
  const sx = Math.sign(dx), sy = Math.sign(dy);
  let x = source.charCodeAt(0) - 97 + sx, y = parseInt(source[1], 10) - 1 + sy;
  const tx = target.charCodeAt(0) - 97, ty = parseInt(target[1], 10) - 1;
  while (x !== tx || y !== ty) {
    if (state.currentPieces[String.fromCharCode(97 + x) + (y + 1)]) return true;
    x += sx; y += sy;
  }
  return false;
}

function canPawnUseAbility(source, target) {
  const mover = state.currentPieces[source];
  const targetPiece = state.currentPieces[target];
  if (!mover || mover.type !== 'p' || (mover.level || 1) < PAWN_FRONT_ABILITY_LEVEL) return false;
  if ((mover.ability_ready_on_cycle || 0) > state.turnCycle) return false;
  if (!targetPiece || targetPiece.color === mover.color) return false;
  if (leavesJumpCheck(source, target, 'pawn')) return false;
  const rankDelta = parseInt(target[1], 10) - parseInt(source[1], 10);
  const forward = mover.color === 'w' ? 1 : -1;
  return source[0] === target[0] && rankDelta === forward;
}

function renderAbilityButtons() {
  clearAbilityButtons();
  if (!state.gameActive || state.awaitingCapture || state.currentDuel) return;
  if (state.chess.turn() !== state.myColor) return;

  Object.entries(state.currentPieces).forEach(([source, piece]) => {
    if (!piece || piece.color !== state.myColor || piece.type !== 'p') return;
    const targetRank = parseInt(source[1], 10) + (piece.color === 'w' ? 1 : -1);
    if (targetRank < 1 || targetRank > 8) return;
    const target = `${source[0]}${targetRank}`;
    if (!canPawnUseAbility(source, target)) return;

    const squareEl = document.querySelector(`#board .square-${target}`);
    if (!squareEl) return;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pawn-ability-btn';
    btn.textContent = 'Ability';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      clearSelection();
      state.awaitingCapture = true;
      clearAbilityButtons();
      socket.emit('useAbility', { from: source, to: target });
    });
    squareEl.appendChild(btn);
  });
}

function isPromotionMove(source, target) {
  const piece = state.chess.get(source);
  if (!piece || piece.type !== 'p') return false;
  if (piece.color === 'w' && target[1] !== '8') return false;
  if (piece.color === 'b' && target[1] !== '1') return false;
  return state.chess.moves({ square: source, verbose: true })
    .some(m => m.to === target && m.promotion);
}

function isValidTarget(source, target) {
  if (state.chess.moves({ square: source, verbose: true }).some(m => m.to === target)) {
    return !leavesJumpCheck(source, target);
  }
  const mover = state.currentPieces[source];
  const tgt = state.currentPieces[target];
  if (canJumpAbility(source, target)) return true;
  if (mover && tgt && tgt.type === 'k' && tgt.color !== mover.color) {
    return canReachForAttack(source, target, mover.type, mover.color);
  }
  return false;
}

export function selectSquare(sq) {
  if (state.selectedSquare === sq) return;
  clearSelection();
  state.selectedSquare = sq;
  const el = document.querySelector('#board .square-' + sq);
  if (el) el.classList.add('highlight-selected');
  showMoveHighlights(sq);
}

export function clearSelection() {
  if (state.selectedSquare) {
    const el = document.querySelector('#board .square-' + state.selectedSquare);
    if (el) el.classList.remove('highlight-selected');
  }
  state.selectedSquare = null;
  clearMoveHighlights();
  queueAbilityButtonsRender();
}

// Returns: 'pending' | 'invalid' | 'no-visual' | 'move-visual'
function attemptMove(source, target) {
  if (isPromotionMove(source, target)) {
    const legalPromo = state.chess.moves({ square: source, verbose: true })
      .find(m => m.to === target);
    if (legalPromo && legalPromo.captured) {
      // Capture-promotion: defer the choice until after the duel resolves.
      state.awaitingCapture = true;
      queueAbilityButtonsRender();
      socket.emit('move', { from: source, to: target });
      return 'move-visual';
    }
    if (leavesJumpCheck(source, target)) return 'invalid';
    const color = state.chess.get(source).color;
    showPromotionPicker(source, target, color);
    return 'pending';
  }

  if (canJumpAbility(source, target)) {
    state.awaitingCapture = true;
    queueAbilityButtonsRender();
    socket.emit('move', { from: source, to: target, ability: true });
    return 'no-visual';
  }

  const targetPiece = state.currentPieces[target];
  const moverPiece = state.currentPieces[source];
  const isKingAttack = !!(
    targetPiece && moverPiece &&
    targetPiece.type === 'k' && targetPiece.color !== moverPiece.color
  );

  const legal = state.chess.moves({ square: source, verbose: true })
    .find(m => m.to === target);
  if (!legal && !isKingAttack) return 'invalid';
  if (legal && !isKingAttack && leavesJumpCheck(source, target)) return 'invalid';

  if (isKingAttack) {
    state.awaitingCapture = true;
    queueAbilityButtonsRender();
    socket.emit('move', { from: source, to: target });
    return 'no-visual';
  }

  if (legal.captured) {
    state.awaitingCapture = true;
    queueAbilityButtonsRender();
    socket.emit('move', { from: source, to: target });
    return 'move-visual';
  }

  let move;
  state.undoFen = state.chess.fen();
  try {
    move = state.chess.move({ from: source, to: target, promotion: 'q' });
  } catch (_) {
    move = null;
  }
  if (!move) return 'invalid';

  socket.emit('move', { from: source, to: target });
  highlightActiveTurn();
  queueAbilityButtonsRender();
  return 'move-visual';
}

function onDragStart(source, piece) {
  if (!state.gameActive) return false;
  if (state.chess.isGameOver()) { showTopToast('Game is over.'); return false; }
  if (state.awaitingCapture) { showTopToast('Resolving combat…'); return false; }
  if ((state.myColor === 'w' && piece.startsWith('b')) ||
      (state.myColor === 'b' && piece.startsWith('w'))) {
    showTopToast('That piece isn’t yours.');
    return false;
  }
  if (state.chess.turn() !== state.myColor) {
    showTopToast('It’s the opponent’s turn.');
    return false;
  }
  showMoveHighlights(source);
}

let lastClickFromDropAt = 0;

function onDrop(source, target) {
  // Same-square drop = a click on a piece without dragging. Chessboard.js's
  // dragged-piece clone breaks the browser click event for this case (click
  // target ends up as the common ancestor, not the square), so we route it
  // through handleSquareClick here directly.
  if (source === target) {
    lastClickFromDropAt = Date.now();
    handleSquareClick(source);
    return 'snapback';
  }

  clearSelection();
  const r = attemptMove(source, target);
  if (r === 'invalid') {
    showTopToast('Invalid move.');
    return 'snapback';
  }
  if (r === 'no-visual' || r === 'pending') return 'snapback';
  // 'move-visual': chessboard.js handles the source->target animation.
}

function handleSquareClick(sq) {
  if (!state.gameActive) return;
  if (state.chess.isGameOver()) { clearSelection(); return; }
  if (state.awaitingCapture) return;

  // Move into a valid target square.
  if (
    state.selectedSquare &&
    state.selectedSquare !== sq &&
    state.chess.turn() === state.myColor &&
    isValidTarget(state.selectedSquare, sq)
  ) {
    const from = state.selectedSquare;
    clearSelection();
    const r = attemptMove(from, sq);
    if (r === 'move-visual' && state.board) {
      state.board.move(from + '-' + sq);
    }
    return;
  }

  // Select / toggle our own piece.
  const piece = state.currentPieces[sq];
  const myTurn = state.chess.turn() === state.myColor;
  if (piece && piece.color === state.myColor && myTurn) {
    if (state.selectedSquare === sq) clearSelection();
    else selectSquare(sq);
    return;
  }

  // Click on empty / opponent square that isn't a valid target.
  clearSelection();
}

function bindBoardClicks() {
  const boardEl = document.getElementById('board');
  if (!boardEl || boardEl._clickBound) return;
  boardEl._clickBound = true;
  boardEl.addEventListener('click', (e) => {
    // onDrop already handled this click (same-square piece click). The
    // browser click may still fire on a common ancestor — ignore it.
    if (Date.now() - lastClickFromDropAt < 200) return;
    let el = e.target;
    while (el && el !== boardEl) {
      if (el.classList) {
        for (const cls of el.classList) {
          const m = cls.match(/^square-([a-h][1-8])$/);
          if (m) { handleSquareClick(m[1]); return; }
        }
      }
      el = el.parentElement;
    }
  });
}

function onSnapEnd() {
  state.board.position(state.chess.fen());
  queueAbilityButtonsRender();
}

export function initPreviewBoard() {
  state.board = Chessboard('board', {
    draggable: false,
    position: 'start',
    pieceTheme: `${PIECES_BASE}/{piece}.png`,
  });
}

export function startBoard(fen, color) {
  state.myColor = color === 'white' ? 'w' : 'b';
  state.chess = new Chess(fen);
  if (state.board) state.board.destroy();
  state.board = Chessboard('board', {
    draggable: true,
    position: fen,
    orientation: color,
    pieceTheme: `${PIECES_BASE}/{piece}.png`,
    onDragStart,
    onDrop,
    onSnapEnd,
  });
  state.gameActive = true;
  state.selectedSquare = null;
  state.awaitingCapture = false;
  setFindBtnEnabled(false);
  setGameControlsEnabled(true);
  hideDrawPrompt();
  showSetup(false);
  showStats(true);
  renderStats();
  highlightActiveTurn();
  bindBoardClicks();
  queueAbilityButtonsRender();
}

export function endGame(payload) {
  state.gameActive = false;
  clearAbilityButtons();
  clearSelection();
  setFindBtnEnabled(state.isAuthenticated);
  hidePlayerCards();
  setGameControlsEnabled(false);
  hideDrawPrompt();
  hidePromotionPicker();
  showSetup(true);
  showStats(false);
  refreshPreviewPieces();
  if (state.board) state.board.destroy();
  state.board = Chessboard('board', {
    draggable: false,
    position: 'start',
    orientation: state.activeSide === 'b' ? 'black' : 'white',
    pieceTheme: `${PIECES_BASE}/{piece}.png`,
  });
  let msg;
  switch (payload.type) {
    case 'checkmate': msg = `Checkmate. ${payload.winner} wins.`; break;
    case 'kingDeath': msg = `The king fell in battle. ${payload.winner} wins.`; break;
    case 'resign':    msg = `${payload.winner} wins by resignation.`; break;
    case 'disconnect': msg = `Opponent disconnected. ${payload.winner} wins.`; break;
    case 'agreement': msg = 'Draw by agreement.'; break;
    case 'stalemate': msg = 'Draw by stalemate.'; break;
    case 'threefold': msg = 'Draw by threefold repetition.'; break;
    case 'insufficient': msg = 'Draw by insufficient material.'; break;
    case 'draw': msg = 'Draw.'; break;
    default: msg = 'Game over.';
  }
  showEndModal(msg, { disconnect: payload.type === 'disconnect' });
  if (state.isAuthenticated) socket.emit('fetchCurrency');
}

// ---------- Socket handlers ----------
socket.on('waiting', () => {
  state.imWaiting = true;
  showFindModal();
});

socket.on('waitingList', ({ players }) => {
  renderWaitingList(players || []);
  showFindModal();
});

socket.on('waitingListUpdate', ({ players }) => {
  if (!isFindModalOpen()) return;
  renderWaitingList(players || []);
});

socket.on('waitingCancelled', () => {
  state.imWaiting = false;
});

socket.on('joinFailed', ({ reason }) => {
  alert(reason || 'Could not join that game.');
});

socket.on('paired', ({ color, fen, pieces, turnCycle, you, opponent, yourPicture, opponentPicture, fairGame, unrated, winRewardTokens }) => {
  state.imWaiting = false;
  hideEndModal();
  hideFindModal();
  const youLabel = you || state.myName || 'You';
  const oppLabel = opponent || 'Opponent';
  const youColor = color === 'white' ? 'White' : 'Black';
  const oppColor = color === 'white' ? 'Black' : 'White';
  const meCode = color === 'white' ? 'w' : 'b';
  const oppCode = meCode === 'w' ? 'b' : 'w';
  state.currentGameMode = describeGameMode(!!fairGame, !!unrated);
  state.turnCycle = turnCycle || 0;
  setPlayerCard('top', oppLabel, opponentPicture, oppColor, oppCode);
  setPlayerCard('bottom', youLabel, yourPicture, youColor, meCode);
  state.currentPieces = pieces || {};
  startBoard(fen, color);
  if (state.currentGameMode === 'fair') {
    showTopToast(`Fair game: all pieces are level 1. Winner gets ${winRewardTokens ?? 5} tokens.`, 3200);
  } else if (state.currentGameMode === 'fair-unrated') {
    showTopToast('Fair unrated game: all pieces are level 1, with no energy cost and no token reward.', 3200);
  } else if (state.currentGameMode === 'unrated') {
    showTopToast('Unrated game: saved levels, no energy cost, no token reward.', 3200);
  }
});

socket.on('moveMade', ({ from, to, promotion, fen, pieces, combat, is_en_passant, is_stationary_capture, turnCycle, ability_used, jump_used, ability_damage, ability_killed }) => {
  if (is_en_passant) showEnPassantToast();
  if (turnCycle != null) state.turnCycle = turnCycle;
  state.undoFen = null;
  if (pieces) state.currentPieces = pieces;
  clearSelection();
  const attackerDied = combat && !combat.attacker_survived;
  if (state.chess.fen() !== fen) {
    if (attackerDied || is_stationary_capture || ability_used || jump_used) {
      try { state.chess.load(fen); } catch (_) {}
    } else {
      try {
        state.chess.move({ from, to, promotion: promotion || 'q' });
      } catch (_) {
        try { state.chess.load(fen); } catch (_) {}
      }
    }
  }
  if (state.board) state.board.position(state.chess.fen());
  if (ability_used) {
    showTopToast(
      ability_killed
        ? `Ability destroyed the piece for ${ability_damage} damage.`
        : `Ability hit for ${ability_damage} damage.`,
      2600,
    );
  }
  renderStats();
  highlightActiveTurn();

  state.awaitingCapture = false;
  queueAbilityButtonsRender();
  if (state.currentDuel) {
    const d = state.currentDuel;
    state.currentDuel = null;
    d.resolve(attackerDied ? 'attacker' : 'defender');
  }
});

socket.on('jumpCheck', ({ color }) => {
  showTopToast(color === state.myColor ? 'Check! A rook/bishop ability threatens your king.' : 'Check (ability)!', 3000);
});

socket.on('illegalMove', ({ reason }) => {
  showTopToast(`Move rejected: ${reason}`);
  if (state.undoFen) {
    // Roll back the optimistic local move so we stay in sync with the server.
    try { state.chess.load(state.undoFen); } catch (_) {}
    state.undoFen = null;
  }
  state.awaitingCapture = false;
  clearSelection();
  if (state.board) state.board.position(state.chess.fen());
  queueAbilityButtonsRender();
});

socket.on('drawOfferSent', () => {
  markDrawOffered();
});

socket.on('drawOffered', () => {
  showDrawPrompt('Opponent offers a draw.', true);
});

socket.on('drawDeclined', () => {
  resetDrawButton();
  showDrawPrompt('Draw offer declined.', false);
  setTimeout(hideDrawPrompt, 2500);
});

socket.on('drawOfferCleared', () => {
  resetDrawButton();
  hideDrawPrompt();
});

socket.on('needPromotion', ({ from, to, color }) => {
  // Duel finished with the attacker surviving; resolve the duel animation
  // for both players, then prompt only the attacker to pick a piece.
  if (state.currentDuel) {
    const d = state.currentDuel;
    state.currentDuel = null;
    d.resolve('defender');
  }
  if (color === state.myColor) {
    showPromotionPicker(from, to, color, { deferred: true });
  }
});

socket.on('gameOver', endGame);

socket.on('rematchRequested', () => {
  if (!isEndModalOpen()) return;
  setRematchStatus('Opponent wants a rematch.');
  setRematchButton({ label: 'Accept Rematch' });
});

socket.on('rematchPending', () => {
  setRematchStatus('Waiting for opponent…');
});

socket.on('rematchUnavailable', () => {
  if (!isEndModalOpen()) return;
  setRematchButton({ label: 'Rematch', disabled: true });
  setRematchStatus('Opponent left — rematch unavailable.');
  state.rematchRequestedByMe = false;
});
