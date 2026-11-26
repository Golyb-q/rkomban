'use strict';

function bindTouchBoard(board) {
  var drag, hold, pageTimer, edge = 0, preview, target, reference, placement;

  function clear() {
    clearTimeout(hold);
    clearInterval(pageTimer);
    edge = 0;
    if (target) target.classList.remove('touch-target');
    if (reference) reference.classList.remove('drop-before', 'drop-after');
    if (preview) {
      preview.remove();
      draggingId = null;
    }
    if (drag) drag.card.classList.remove('dragging');
    drag = preview = target = reference = null;
  }

  function aim() {
    var rect = board.getBoundingClientRect();
    var x = drag.x, y = drag.y;
    preview.style.left = x + 'px';
    preview.style.top = y + 'px';
    if (target) target.classList.remove('touch-target');
    if (reference) reference.classList.remove('drop-before', 'drop-after');
    var hit = document.elementFromPoint(x, y);
    target = hit && hit.closest('.column');
    reference = hit && hit.closest('.card');
    var direction = y >= rect.top && y <= rect.bottom ?
      (x < rect.left + 32 ? -1 : x > rect.right - 32 ? 1 : 0) : 0;
    if (direction) {
      // At the paging edge the destination is the main visible column.
      var center = document.elementFromPoint(rect.left + rect.width / 2, y);
      target = center && center.closest('.column');
      reference = null;
    }
    if (target) target.classList.add('touch-target');
    if (reference && reference !== drag.card) {
      placement = getDropPosition({clientY: y}, reference);
      reference.classList.add('drop-' + placement);
    }
    if (edge !== direction) {
      clearInterval(pageTimer);
      edge = direction;
      if (edge) pageTimer = setInterval(function() {
        var next = target && (edge > 0 ? target.nextElementSibling : target.previousElementSibling);
        if (next) board.scrollLeft += next.getBoundingClientRect().left - rect.left;
        aim();
      }, 500);
    }
  }

  board.addEventListener('touchstart', function(e) {
    clear();
    var card = e.target.closest('.card');
    if (!card || e.target.closest('button') || e.touches.length !== 1 ||
        !matchMedia('(max-width: 1050px)').matches) return;
    drag = {card: card, x: e.touches[0].clientX, y: e.touches[0].clientY};
    hold = setTimeout(function() {
      if (!card.isConnected) { clear(); return; }
      draggingId = card.dataset.id;
      preview = document.createElement('div');
      preview.className = 'touch-preview';
      preview.textContent = card.querySelector('.card-title').textContent;
      document.body.appendChild(preview);
      card.classList.add('dragging');
      aim();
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
    aim();
  }, {passive: false});
  board.addEventListener('touchend', function(e) {
    if (!preview) { clear(); return; }
    e.preventDefault();
    var id = drag.card.dataset.id;
    var status = target && target.dataset.status;
    var ref = reference && reference.dataset.id;
    var position = placement;
    var valid = drag.card.isConnected && status && ref !== id;
    clear();
    if (valid) {
      logicMoveToColumn(id, status, ref, position);
      render({preserveScroll: true});
    }
  }, {passive: false});
  board.addEventListener('touchcancel', clear);
  window.addEventListener('blur', clear);
}
