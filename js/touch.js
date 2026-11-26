'use strict';

function bindTouchBoard(board) {
  var drag, hold, pageTimer, edge = 0, preview, target, reference, placement;
  var frame = 0;
  var slideFrame = 0;
  var boardBounds, measuredCard, cardMiddle, lastHitTime = -Infinity;
  var paintedX, paintedY;
  var crumb;
  var pathTimer, pathEdge = 0, pathBounds;
  var reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

  function queueAim() {
    if (!preview || frame) return;
    frame = requestAnimationFrame(function(time) {
      frame = 0;
      if (time - lastHitTime >= 40) {
        aim();
        lastHitTime = time;
      } else {
        // Finish the pending hit test even if the finger stops moving.
        queueAim();
      }
      paintPreview();
    });
  }

  function paintPreview() {
    var x = drag.x, y = drag.y;
    if (x === paintedX && y === paintedY) return;
    preview.style.transform = 'translate3d(' + x + 'px,' + y + 'px,0) translate(-50%,calc(-100% - 14px))';
    paintedX = x;
    paintedY = y;
  }

  function invalidateBounds() {
    pathBounds = boardBounds = measuredCard = null;
    queueAim();
  }

  function clear() {
    cancelAnimationFrame(slideFrame);
    slideFrame = 0;
    board.classList.remove('touch-paging');
    cancelAnimationFrame(frame);
    frame = 0;
    clearTimeout(hold);
    clearInterval(pageTimer);
    clearInterval(pathTimer);
    pathEdge = 0;
    pathBounds = null;
    edge = 0;
    boardBounds = measuredCard = paintedX = paintedY = null;
    lastHitTime = -Infinity;
    if (target) target.classList.remove('touch-target');
    if (reference) reference.classList.remove('drop-before', 'drop-after', 'drop-inside');
    if (crumb) crumb.classList.remove('crumb-drop');
    crumb = null;
    if (preview) {
      preview.remove();
      draggingId = null;
    }
    if (drag) drag.card.classList.remove('dragging');
    drag = preview = target = reference = null;
  }

  function updatePathScroll(hit, x) {
    var path = els.crumbs;
    var direction = 0;
    if (hit && path.contains(hit)) {
      var rect = pathBounds || (pathBounds = path.getBoundingClientRect());
      if (x < rect.left + 36 && path.scrollLeft > 1) direction = -1;
      if (x > rect.right - 36 && path.scrollLeft + path.clientWidth < path.scrollWidth - 1) direction = 1;
    }
    if (direction === pathEdge) return;
    clearInterval(pathTimer);
    pathEdge = direction;
    if (direction) pathTimer = setInterval(function() {
      path.scrollLeft += direction * 8;
      queueAim();
    }, 32);
  }

  function page() {
    if (!target || slideFrame) return;
    var next = edge > 0 ? target.nextElementSibling : target.previousElementSibling;
    if (!next) return;
    var start = board.scrollLeft;
    var end = Math.min(board.scrollWidth - board.clientWidth, Math.max(0,
      start + next.getBoundingClientRect().left - board.getBoundingClientRect().left));
    if (reducedMotion.matches) {
      board.scrollLeft = end;
      queueAim();
      return;
    }
    var began = performance.now();
    function slide(time) {
      var progress = Math.min(1, Math.max(0, (time - began) / 340));
      var eased = progress * progress * (3 - 2 * progress);
      board.scrollLeft = start + (end - start) * eased;
      slideFrame = progress < 1 ? requestAnimationFrame(slide) : 0;
      queueAim();
    }
    slideFrame = requestAnimationFrame(slide);
  }

  function aim() {
    var rect = boardBounds || (boardBounds = board.getBoundingClientRect());
    var x = drag.x, y = drag.y;
    var direction = y >= rect.top && y <= rect.bottom ?
      (x < rect.left + 32 ? -1 : x > rect.right - 32 ? 1 : 0) : 0;
    var hit = document.elementFromPoint(direction ? rect.left + rect.width / 2 : x, y);
    updatePathScroll(hit, x);
    var column = hit && hit.closest('.column');
    var card = !direction && hit ? hit.closest('.card') : null;
    var level = hit && hit.closest('.crumbs button[data-board-id]');
    if (level && (level.dataset.boardId === state.currentId ||
        !canMoveToContainer(drag.card.dataset.id, level.dataset.boardId))) level = null;
    if (crumb !== level) {
      if (crumb) crumb.classList.remove('crumb-drop');
      crumb = level;
      if (crumb) crumb.classList.add('crumb-drop');
    }
    var position = null;
    if (card && card !== drag.card) {
      if (card !== measuredCard) {
        var bounds = card.getBoundingClientRect();
        cardMiddle = bounds.top + bounds.height / 2;
        measuredCard = card;
      }
      position = y < cardMiddle ? 'before' : 'after';
      if (hit.closest('.nest-zone')) position = 'inside';
    }
    if (target !== column) {
      if (target) target.classList.remove('touch-target');
      target = column;
      if (target) target.classList.add('touch-target');
    }
    if (reference !== card || placement !== position) {
      if (reference && placement) reference.classList.remove('drop-' + placement);
      reference = card;
      placement = position;
      if (position) card.classList.add('drop-' + position);
    }
    if (edge !== direction) {
      clearInterval(pageTimer);
      edge = direction;
      if (edge) pageTimer = setTimeout(function() {
        page();
        pageTimer = setInterval(page, 680);
      }, 200);
    }
  }

  // Horizontal paging leaves vertical card midpoints unchanged.
  window.addEventListener('scroll', function(e) {
    if (e.target === board || e.target === els.crumbs) queueAim();
    else if (preview) invalidateBounds();
  }, {capture: true, passive: true});
  window.addEventListener('resize', invalidateBounds);
  board.addEventListener('touchstart', function(e) {
    clear();
    var card = e.target.closest('.card');
    if (!card || e.target.closest('button') || e.touches.length !== 1 ||
        !matchMedia('(max-width: 1050px)').matches) return;
    drag = {card: card, x: e.touches[0].clientX, y: e.touches[0].clientY};
    hold = setTimeout(function() {
      if (!card.isConnected) { clear(); return; }
      draggingId = card.dataset.id;
      board.classList.add('touch-paging');
      var parentCrumb = els.crumbs.querySelector('button:nth-last-of-type(2)');
      if (parentCrumb) els.crumbs.scrollLeft += parentCrumb.getBoundingClientRect().right - els.crumbs.getBoundingClientRect().right;
      preview = document.createElement('div');
      preview.className = 'touch-preview';
      preview.textContent = card.querySelector('.card-title').textContent;
      document.body.appendChild(preview);
      card.classList.add('dragging');
      aim();
      paintPreview();
    }, 360);
  }, {passive: true});
  board.addEventListener('contextmenu', function(e) { if (drag) e.preventDefault(); });
  board.addEventListener('dragstart', function(e) {
    if (drag) { e.preventDefault(); e.stopPropagation(); }
  }, true);
  board.addEventListener('touchmove', function(e) {
    if (!drag) return;
    var touch = e.touches[0];
    if (!preview) {
      if (Math.hypot(touch.clientX - drag.x, touch.clientY - drag.y) > 8) clear();
      return;
    }
    e.preventDefault();
    drag.x = touch.clientX;
    drag.y = touch.clientY;
    queueAim();
  }, {passive: false});
  board.addEventListener('touchend', function(e) {
    if (!preview) { clear(); return; }
    e.preventDefault();
    var last = e.changedTouches[0];
    drag.x = last.clientX;
    drag.y = last.clientY;
    boardBounds = measuredCard = null;
    aim();
    var id = drag.card.dataset.id;
    var status = target && target.dataset.status;
    var ref = reference && reference.dataset.id;
    var position = placement;
    var levelId = crumb && crumb.dataset.boardId;
    var valid = drag.card.isConnected && (levelId || (status && ref !== id));
    clear();
    if (valid) {
      if (levelId) logicMoveToContainer(id, levelId);
      else if (position === 'inside') logicMoveInside(id, ref);
      else logicMoveToColumn(id, status, ref, position);
      render({preserveScroll: true});
    }
  }, {passive: false});
  board.addEventListener('touchcancel', clear);
  window.addEventListener('blur', clear);
}
