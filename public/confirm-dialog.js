// Reusable dark-themed native <dialog> confirmation & prompt helper (textContent-only, CSP-safe).
import { t } from './i18n.js';

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null && text !== '') node.textContent = text;
  if (className) node.className = className;
  return node;
}

/**
 * Opens a modal <dialog class="confirm-dialog">.
 * - Standard confirm: resolves to `true` (confirmed) or `false` (cancelled).
 * - Prompt mode (when `promptLabel` or `promptDefault !== undefined` is given): resolves to the entered string or `null`.
 */
export function confirmDialog({
  title = '',
  body = '',
  confirmLabel,
  cancelLabel,
  danger = false,
  promptLabel = '',
  promptDefault,
} = {}) {
  if (typeof document === 'undefined' || !document.body) {
    return Promise.resolve(promptDefault !== undefined || promptLabel ? null : false);
  }
  const isPrompt = Boolean(promptLabel) || promptDefault !== undefined;
  const dialog = el('dialog', null, 'confirm-dialog');
  const form = el('form', null, 'confirm-body');
  if (title) form.append(el('h2', title));
  if (body) {
    const p = el('p', body, 'confirm-message');
    form.append(p);
  }
  let input = null;
  if (isPrompt) {
    const wrap = el('label', null, 'field');
    if (promptLabel) wrap.append(el('span', promptLabel, 'field-label'));
    input = el('input');
    input.type = 'text';
    input.value = String(promptDefault ?? '');
    input.autocomplete = 'off';
    wrap.append(input);
    form.append(wrap);
  }
  const buttons = el('div', null, 'buttons');
  const okBtn = el('button', confirmLabel || t('s.confirm.continue'), danger ? 'ghost-danger' : 'primary');
  okBtn.type = 'submit';
  const cancelBtn = el('button', cancelLabel || t('common.cancel'));
  cancelBtn.type = 'button';
  buttons.append(okBtn, cancelBtn);
  form.append(buttons);
  dialog.append(form);
  document.body.append(dialog);

  return new Promise(resolve => {
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      if (dialog.open) dialog.close();
      dialog.remove();
      resolve(value);
    };
    form.addEventListener('submit', event => {
      event.preventDefault();
      finish(isPrompt ? input.value : true);
    });
    cancelBtn.addEventListener('click', () => finish(isPrompt ? null : false));
    dialog.addEventListener('cancel', event => {
      event.preventDefault();
      finish(isPrompt ? null : false);
    });
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    if (input) {
      input.focus();
      input.select();
    } else {
      okBtn.focus();
    }
  });
}
