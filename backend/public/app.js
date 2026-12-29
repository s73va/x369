// The owner's page. The owner's key lives in this browser only; it arrives in
// the part of the link after "#", which browsers never send to the server.
const KEY = 'x369-owner-key';
const POLL_MS = 8000;
const IDLE_MS = 10 * 60 * 1000;
const main = document.getElementById('main');
const dialog = document.getElementById('dialog');
const toastBox = document.getElementById('toast');

let ownerKey = null;
let shown = '';
let lastActive = Date.now();

/** Builds an element. Text is always set as text, never as HTML: agents write some of it. */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (name === 'class') node.className = value;
    else if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else if (name in node) node[name] = value;
    else node.setAttribute(name, value);
  }
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
}

async function api(path, body) {
  let res;
  try {
    res = await fetch(`/api/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', ...(ownerKey && { authorization: `Bearer ${ownerKey}` }) },
      body: body && JSON.stringify(body),
    });
  } catch {
    throw new Error('Could not reach x369. Check your internet and try again.');
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(json.error?.message ?? 'Something went wrong. Try again.'), { code: json.error?.code });
  return json;
}

function toast(message) {
  toastBox.textContent = message;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (toastBox.textContent = ''), 4000);
}

const pounds = (amount) => {
  const [whole, pence] = amount.split('.');
  return `£${whole.replace(/\B(?=(\d{3})+$)/g, ',')}.${pence}`;
};
const when = (iso) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

// ---- Dialogs ---------------------------------------------------------------

function openDialog(title, ...content) {
  dialog.replaceChildren(el('div', { class: 'stack' }, el('h2', { id: 'dialog-title', tabIndex: -1 }, title), ...content));
  if (!dialog.open) dialog.showModal();
}
const closeButton = (label = 'Cancel') => el('button', { type: 'button', onclick: () => dialog.close() }, label);

function form(fields, submitLabel, onSubmit, cancel = true) {
  const error = el('p', { class: 'error', role: 'alert' });
  const submit = el('button', { class: 'main' }, submitLabel);
  return el(
    'form',
    {
      noValidate: true,
      onsubmit: async (event) => {
        event.preventDefault();
        error.textContent = '';
        submit.disabled = true;
        try {
          await onSubmit(new FormData(event.target));
        } catch (problem) {
          error.textContent = problem.message;
          event.target.querySelector('[name=pin]')?.select();
        } finally {
          submit.disabled = false;
        }
      },
    },
    ...fields,
    error,
    cancel ? el('div', { class: 'actions' }, closeButton(), submit) : submit,
  );
}
const field = (label, name, props = {}, hint) =>
  el('label', {}, label, el('input', { name, autocomplete: 'off', ...props }), hint ? el('span', { class: 'muted small' }, hint) : null);
const pinField = (label = 'Your PIN') =>
  field(label, 'pin', { class: 'pin', type: 'password', inputMode: 'numeric', maxLength: 6, autocomplete: 'off' });

function copyBlock(label, value) {
  return el(
    'div',
    { class: 'copy' },
    el('h3', {}, label),
    el('div', { class: 'code' }, value),
    el('button', {
      type: 'button',
      onclick: async (event) => {
        try {
          await navigator.clipboard.writeText(value);
          event.target.textContent = 'Copied';
        } catch {
          event.target.textContent = 'Select the text above to copy it';
        }
      },
    }, 'Copy'),
  );
}

function agentDialog(wallet, agent) {
  const picked = agent ? agent.payeeIds : wallet.payees.map((p) => p.id);
  openDialog(
    agent ? `Change ${agent.name}` : 'Add an agent',
    form(
      [
        field('Name', 'name', { value: agent?.name ?? '', placeholder: 'Claude', maxLength: 40 }),
        field('Most it can ask for in a month (£)', 'monthlyLimit', { value: agent?.monthlyLimit ?? '1000.00', inputMode: 'decimal' }),
        field('Most for one payment (£)', 'paymentLimit', { value: agent?.paymentLimit ?? '500.00', inputMode: 'decimal' }),
        el('fieldset', {}, el('legend', {}, 'Who it can ask to pay'),
          ...wallet.payees.map((p) =>
            el('label', { class: 'check' }, el('input', { type: 'checkbox', name: 'payeeIds', value: p.id, checked: picked.includes(p.id) }), p.name))),
        pinField(),
      ],
      agent ? 'Save' : 'Add agent',
      async (data) => {
        const body = {
          name: data.get('name'),
          monthlyLimit: data.get('monthlyLimit'),
          paymentLimit: data.get('paymentLimit'),
          payeeIds: data.getAll('payeeIds'),
          pin: data.get('pin'),
        };
        const result = await api(agent ? `agents/${agent.id}` : 'agents', body);
        if (agent) {
          dialog.close();
          toast('Saved');
        } else connectDialog(body.name, result.token);
        await refresh();
      },
    ),
  );
}

function connectDialog(name, token) {
  const address = `${location.origin}/mcp/${token}`;
  openDialog(
    `Connect ${name}`,
    el('p', {}, 'Use one of these. The address is private to this agent and is shown only once, so copy it now. It lets an agent ask for payments, never make them.'),
    copyBlock('Claude app or website', address),
    el('p', { class: 'muted small' }, 'In Claude, open Customize, then Connectors, then Add custom connector. Paste the address and choose “No sign-in” if it asks.'),
    copyBlock('Claude Code', `claude mcp add --transport http x369 ${address}`),
    copyBlock('Codex', `codex mcp add x369 --url ${address}`),
    copyBlock('Then ask it', 'Use x369 to pay invoice INV-104 from Northside Print. It is £240.00 for printing our new menus.'),
    closeButton('Done'),
  );
}

const pinDialog = (title, detail, label, run) =>
  openDialog(title, ...detail, form([pinField()], label, async (data) => {
    await run(data.get('pin'));
    dialog.close();
    await refresh();
  }));

// ---- Pages -----------------------------------------------------------------

function requestCard(request) {
  const decline = el('button', {
    onclick: async () => {
      decline.disabled = true;
      try {
        await api(`requests/${request.id}/decline`, {});
        toast('Declined. Nothing was paid.');
      } catch (error) {
        toast(error.message);
      }
      await refresh();
      decline.disabled = false;
    },
  }, 'Decline');
  return el('article', { class: 'card waiting' },
    el('p', { class: 'amount' }, pounds(request.amount)),
    el('p', {}, 'to ', el('strong', {}, request.payee), ` for invoice ${request.invoice}`),
    el('div', { class: 'quote' }, el('p', { class: 'muted small' }, `${request.agent} says`), el('p', {}, request.reason)),
    el('p', { class: 'muted small' }, `Asked ${when(request.createdAt)}`),
    el('div', { class: 'actions' }, decline,
      el('button', {
        class: 'main',
        onclick: () => pinDialog(
          `Pay ${pounds(request.amount)}?`,
          [el('p', {}, 'To ', el('strong', {}, request.payee), ` for invoice ${request.invoice}. Check it against the invoice itself.`)],
          'Pay',
          async (pin) => {
            await api(`requests/${request.id}/approve`, { pin });
            toast(`Paid ${pounds(request.amount)} to ${request.payee}`);
          },
        ),
      }, 'Approve')),
  );
}

/** The receipt as label and value pairs, used for both the screen and the copied text. */
const receiptRows = (r) => [
  ['Paid to', r.payee],
  ['Invoice', r.invoice],
  ['Paid from', `${r.business} (test wallet)`],
  ['Paid on', when(r.paidAt)],
  ['Asked by', `${r.agent.name} (agent ${r.agent.id}), ${when(r.askedAt)}`],
  ['Reason it gave', r.agent.reason],
  ['Approved by', 'The wallet owner, using their PIN'],
  ['Limit for one payment', pounds(r.limits.onePayment)],
  ['Monthly limit', `${pounds(r.limits.monthly)}, with ${pounds(r.limits.paidThisMonth)} used including this payment`],
  ['Could ask to pay', r.limits.approvedPayees.join(', ')],
  ['Payment reference', r.transferId],
];
const RECEIPT_NOTE = 'The agent’s name was chosen by the wallet owner. x369 has not checked who runs it. Test money only.';

function receiptDialog(receipt) {
  const rows = receiptRows(receipt);
  const asText = [`x369 receipt ${receipt.number}`, `Amount: ${pounds(receipt.amount)}`, ...rows.map(([k, v]) => `${k}: ${v}`), RECEIPT_NOTE].join('\n');
  const copy = el('button', {
    class: 'main',
    onclick: async () => {
      try {
        await navigator.clipboard.writeText(asText);
        copy.textContent = 'Copied';
      } catch {
        copy.textContent = 'Could not copy';
      }
    },
  }, 'Copy receipt');
  openDialog(
    `Receipt ${receipt.number}`,
    el('p', { class: 'amount' }, pounds(receipt.amount)),
    el('dl', { class: 'receipt' }, ...rows.map(([k, v]) => el('div', {}, el('dt', {}, k), el('dd', {}, v)))),
    el('p', { class: 'muted small' }, 'Limits are shown as they were when this was approved. ', RECEIPT_NOTE),
    el('div', { class: 'actions' }, closeButton('Close'), copy),
  );
  // The buttons are at the bottom, so start a long receipt at its top instead.
  dialog.querySelector('h2').focus();
  dialog.scrollTop = 0;
}

function agentCard(wallet, agent) {
  const names = wallet.payees.filter((p) => agent.payeeIds.includes(p.id)).map((p) => p.name);
  return el('article', { class: 'card' },
    el('div', { class: 'row' }, el('h3', {}, agent.name), el('span', { class: `tag ${agent.on ? 'on' : ''}` }, agent.on ? 'On' : 'Off')),
    el('progress', { class: 'bar', max: Number(agent.monthlyLimit), value: Number(agent.paidThisMonth), 'aria-label': 'Paid this month' }),
    el('p', {}, `${pounds(agent.paidThisMonth)} paid of ${pounds(agent.monthlyLimit)} this month`),
    el('p', { class: 'muted small' }, `Up to ${pounds(agent.paymentLimit)} at a time. ${names.length ? `Can ask to pay ${names.join(', ')}.` : 'No approved payees yet.'}`),
    el('p', { class: 'muted small' }, agent.lastSeenAt ? `Last asked ${when(agent.lastSeenAt)}` : 'Has not asked for anything yet'),
    el('div', { class: 'actions' },
      el('button', { onclick: () => agentDialog(wallet, agent) }, 'Change limits'),
      agent.on
        ? el('button', {
            class: 'danger',
            onclick: async () => {
              try {
                await api(`agents/${agent.id}/off`, {});
                toast(`${agent.name} is off. Its waiting requests were cancelled.`);
              } catch (error) {
                toast(error.message);
              }
              await refresh();
            },
          }, 'Switch off')
        : el('button', {
            onclick: () => pinDialog(`Switch ${agent.name} on?`, [], 'Switch on', (pin) => api(`agents/${agent.id}/on`, { pin })),
          }, 'Switch on')),
  );
}

function walletPage(wallet) {
  const waiting = wallet.requests.filter((r) => r.status === 'waiting');
  const past = wallet.requests.filter((r) => r.status !== 'waiting').slice(0, 30);
  document.title = waiting.length ? `(${waiting.length}) x369` : 'x369';
  main.replaceChildren(
    el('section', {}, el('h1', {}, wallet.name),
      el('div', { class: 'balance' }, 'Balance', el('strong', {}, pounds(wallet.balance)))),
    el('section', {}, el('h2', {}, waiting.length ? `Waiting for you (${waiting.length})` : 'Waiting for you'),
      ...(waiting.length ? waiting.map(requestCard) : [el('p', { class: 'muted' }, 'Nothing to approve. When an agent asks for a payment, it shows up here.')])),
    el('section', {},
      el('div', { class: 'row' }, el('h2', {}, 'Agents'), el('button', { onclick: () => agentDialog(wallet) }, 'Add agent')),
      ...(wallet.agents.length ? wallet.agents.map((a) => agentCard(wallet, a)) : [el('p', { class: 'muted' }, 'Add Claude, Codex or another agent and set what it is allowed to ask for.')])),
    el('section', {},
      el('div', { class: 'row' }, el('h2', {}, 'Payees'),
        el('button', {
          onclick: () => openDialog('Add a payee', form([field('Business name', 'name', { maxLength: 60 }), pinField()], 'Add payee', async (data) => {
            await api('payees', { name: data.get('name'), pin: data.get('pin') });
            dialog.close();
            toast('Added. Use “Change limits” to let an agent ask to pay them.');
            await refresh();
          })),
        }, 'Add payee')),
      el('ul', { class: 'list' }, ...wallet.payees.map((p) => el('li', {}, p.name)))),
    past.length
      ? el('section', {}, el('h2', {}, 'History'),
          el('ul', { class: 'list' }, ...past.map((r) =>
            el('li', { class: 'row' },
              el('div', {}, el('p', {}, `${pounds(r.amount)} to ${r.payee}`), el('p', { class: 'muted small' }, `${r.invoice}, asked by ${r.receipt?.agent.name ?? r.agent}, ${when(r.decidedAt)}`),
                r.receipt ? el('button', { class: 'link', onclick: () => receiptDialog(r.receipt) }, `Receipt ${r.receipt.number}`) : null),
              el('span', { class: `tag ${r.status}` }, r.status[0].toUpperCase() + r.status.slice(1))))))
      : '',
    el('section', {}, el('button', {
      onclick: () => openDialog('Open on another device',
        el('p', {}, 'Open this private link on your phone to approve from there. Keep it to yourself and never give it to an agent.'),
        copyBlock('Your private link', `${location.origin}/#wallet=${ownerKey}`), closeButton('Done')),
    }, 'Open on another device')),
  );
}

function startPage(invite) {
  main.replaceChildren(
    el('section', {}, el('h1', {}, 'Let AI agents ask. You approve.'),
      el('p', { class: 'muted' }, 'Open a test wallet with £5,000 of pretend money, connect Claude or Codex, and approve each payment yourself.')),
    form(
      [field('Business name', 'name', { maxLength: 60 }), pinField('Choose a 6-digit PIN'),
        el('p', { class: 'muted small' }, 'You need the PIN to pay or to change a limit. It can’t be recovered, and you should never tell it to an agent. Don’t reuse your bank PIN.')],
      'Open test wallet',
      async (data) => {
        const result = await api('wallets', { invite, name: data.get('name'), pin: data.get('pin') });
        remember(result.ownerKey);
        await refresh();
      },
      false,
    ),
  );
}

const messagePage = (title, detail) => main.replaceChildren(el('section', {}, el('h1', {}, title), el('p', { class: 'muted' }, detail)));

function remember(key) {
  ownerKey = key;
  try {
    localStorage.setItem(KEY, key);
  } catch {
    // Private browsing: the wallet stays open until the page is closed.
  }
}

async function refresh() {
  try {
    const wallet = await api('wallet');
    const next = JSON.stringify(wallet);
    // Redraw only when something changed, so a tap is never lost to a refresh.
    if (next !== shown) {
      shown = next;
      walletPage(wallet);
    }
  } catch (error) {
    if (error.code === 'unauthorized') {
      ownerKey = null;
      messagePage('This wallet link does not work', 'Check that you copied the whole link.');
    } else if (!shown) messagePage('Could not open your wallet', error.message);
  }
}

async function start() {
  const link = new URLSearchParams(location.hash.slice(1));
  // Take secrets out of the address bar so they are not left in view or shared by mistake.
  if (location.hash) history.replaceState(null, '', location.pathname);
  let saved = null;
  try {
    saved = localStorage.getItem(KEY);
  } catch {
    // Storage is blocked, so there is nothing saved.
  }
  shown = '';
  if (link.get('wallet')) remember(link.get('wallet'));
  else ownerKey = saved;
  if (ownerKey) await refresh();
  else if (link.get('invite')) startPage(link.get('invite'));
  else messagePage('x369 agent wallet', 'You need an invite link to open a test wallet.');
}

for (const type of ['pointerdown', 'keydown']) addEventListener(type, () => (lastActive = Date.now()));
addEventListener('hashchange', start);
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !ownerKey) return;
  lastActive = Date.now();
  refresh();
});
setInterval(() => {
  if (ownerKey && !document.hidden && Date.now() - lastActive < IDLE_MS) refresh();
}, POLL_MS);
start();
