import { createPublicClient, formatUnits, http, keccak256 } from 'viem';
import { mainnet } from 'viem/chains';
import {
  buildRescueTransactions,
  DEFAULT_BUILDER_URL,
  DEFAULT_RPC_URL,
  inspectPosition,
  normalizePrivateKey,
  parsePrefillFromHash,
  sendBundleToBuilder,
  signRescueBundle,
  simulateRescueBundle,
  sweepSponsorLeftovers,
  validateRescueAddresses,
  type PositionSnapshot,
} from './rescue';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const compromisedEl = $<HTMLInputElement>('compromised');
const sponsorEl = $<HTMLInputElement>('sponsor');
const recipientEl = $<HTMLInputElement>('recipient');
const rpcUrlEl = $<HTMLInputElement>('rpcUrl');
const builderUrlEl = $<HTMLInputElement>('builderUrl');
const priorityGweiEl = $<HTMLInputElement>('priorityGwei');
const checkBtn = $<HTMLButtonElement>('checkBtn');
const checkErrorEl = $<HTMLDivElement>('checkError');

const step2El = $<HTMLElement>('step-2');
const summaryEl = $<HTMLDivElement>('summary');
const txPlanEl = $<HTMLDivElement>('txPlan');

const step3El = $<HTMLElement>('step-3');
const sponsorKeyEl = $<HTMLInputElement>('sponsorKey');
const compromisedKeyEl = $<HTMLInputElement>('compromisedKey');
const runBtn = $<HTMLButtonElement>('runBtn');
const stopBtn = $<HTMLButtonElement>('stopBtn');
const sweepBtn = $<HTMLButtonElement>('sweepBtn');
const logEl = $<HTMLPreElement>('log');

let currentSnapshot: PositionSnapshot | null = null;
let stopRequested = false;

// Apply validated prefill from URL fragment (never sent to server) and strip fragment from address bar.
if (window.location.hash) {
  const prefill = parsePrefillFromHash(window.location.hash);
  if (prefill.compromised) compromisedEl.value = prefill.compromised;
  if (prefill.recipient) recipientEl.value = prefill.recipient;
  if (prefill.compromised || prefill.recipient) {
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }
}

function appendLog(line: string) {
  logEl.classList.remove('hidden');
  logEl.textContent += `[${new Date().toLocaleTimeString()}] ${line}\n`;
  logEl.scrollTop = logEl.scrollHeight;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function renderSnapshot(snap: PositionSnapshot) {
  const debtsHtml =
    snap.debts.length === 0
      ? '<p class="pill-ok">No active debt.</p>'
      : `<ul class="list">${snap.debts
          .map((d) => {
            const enough = d.sponsorBalance >= d.repayBufferAmount;
            const status = enough
              ? `<span class="pill-ok">Ready</span> (sponsor wallet has ${formatUnits(d.sponsorBalance, d.decimals)} ${escapeHtml(d.symbol)})`
              : `<span class="pill-err">Needs at least ${formatUnits(d.repayBufferAmount, d.decimals)} ${escapeHtml(d.symbol)}</span> (sponsor wallet has ${formatUnits(d.sponsorBalance, d.decimals)})`;
            return `<li><strong>${formatUnits(d.fullDebt, d.decimals)} ${escapeHtml(d.symbol)}</strong> debt — ${status}</li>`;
          })
          .join('')}</ul>`;

  const collHtml =
    snap.collaterals.length === 0
      ? '<p class="pill-warn">No collateral found on this wallet.</p>'
      : `<ul class="list">${snap.collaterals
          .map((c) => {
            const holdNote =
              c.hold > 0n
                ? ` <span class="pill-warn">(${formatUnits(c.hold, c.decimals)} locked in an open order)</span>`
                : '';
            return `<li><strong>${formatUnits(c.avail, c.decimals)} ${escapeHtml(c.symbol)}</strong> ready to move to your new safe wallet${holdNote}</li>`;
          })
          .join('')}</ul>`;

  const ethOk = snap.sponsorEthBalance >= snap.totalSponsorEthNeededWei;
  const ethStatus = ethOk
    ? `<span class="pill-ok">Ready</span> (${formatUnits(snap.sponsorEthBalance, 18).slice(0, 8)} ETH available, needs ~${formatUnits(snap.totalSponsorEthNeededWei, 18).slice(0, 8)} ETH)`
    : `<span class="pill-err">Needs at least ${formatUnits(snap.totalSponsorEthNeededWei, 18).slice(0, 8)} ETH for gas</span> (sponsor wallet has ${formatUnits(snap.sponsorEthBalance, 18).slice(0, 8)} ETH)`;

  summaryEl.innerHTML = `
    <p><strong>Block:</strong> ${snap.blockNumber.toString()}</p>
    <p><strong>Loan to repay (paid by sponsor <code>${escapeHtml(snap.sponsor)}</code>):</strong></p>
    ${debtsHtml}
    <p><strong>Collateral going straight to your new safe receiving wallet (<code>${escapeHtml(snap.recipient)}</code>):</strong></p>
    ${collHtml}
    <p><strong>Sponsor wallet ETH for gas:</strong> ${ethStatus}</p>
  `;

  const txs = buildRescueTransactions(snap);
  txPlanEl.innerHTML =
    txs.length === 0
      ? '<p class="pill-warn">Nothing to repay or withdraw.</p>'
      : `<p><strong>Protected sequence (${txs.length} steps in one block):</strong></p>
         <ol class="list">${txs.map((t) => `<li>${escapeHtml(t.label)}</li>`).join('')}</ol>`;

  step2El.classList.remove('hidden');
  step3El.classList.toggle('hidden', txs.length === 0);
}

checkBtn.addEventListener('click', async () => {
  checkErrorEl.classList.add('hidden');
  checkBtn.disabled = true;
  checkBtn.textContent = 'Checking...';
  try {
    const addrs = validateRescueAddresses(
      compromisedEl.value,
      sponsorEl.value,
      recipientEl.value,
    );
    compromisedEl.value = addrs.compromised;
    sponsorEl.value = addrs.sponsor;
    recipientEl.value = addrs.recipient;
    const snap = await inspectPosition({
      ...addrs,
      rpcUrl: rpcUrlEl.value.trim() || DEFAULT_RPC_URL,
      priorityFeeGwei: Number(priorityGweiEl.value) || 2,
    });
    currentSnapshot = snap;
    renderSnapshot(snap);
  } catch (err) {
    checkErrorEl.textContent = err instanceof Error ? err.message : String(err);
    checkErrorEl.classList.remove('hidden');
  } finally {
    checkBtn.disabled = false;
    checkBtn.textContent = 'Check Position';
  }
});

stopBtn.addEventListener('click', () => {
  stopRequested = true;
  appendLog('Stop requested. Halting after current round.');
});

sweepBtn.addEventListener('click', async () => {
  if (!currentSnapshot) return;
  sweepBtn.disabled = true;
  runBtn.disabled = true;
  try {
    const sponsorKey = normalizePrivateKey(sponsorKeyEl.value);
    const { privateKeyToAccount } = await import('viem/accounts');
    const sponsorAccount = privateKeyToAccount(sponsorKey);
    if (sponsorAccount.address.toLowerCase() !== currentSnapshot.sponsor.toLowerCase()) {
      throw new Error(
        `Sponsor key does not match ${currentSnapshot.sponsor} (got ${sponsorAccount.address}).`,
      );
    }
    appendLog(`Checking sponsor wallet (${currentSnapshot.sponsor}) for leftover tokens and ETH...`);
    const { txHashes } = await sweepSponsorLeftovers({
      sponsorKey,
      recipient: currentSnapshot.recipient,
      tokenAssets: currentSnapshot.debts.map((d) => d.asset),
      rpcUrl: rpcUrlEl.value.trim() || DEFAULT_RPC_URL,
      priorityFeeGwei: Number(priorityGweiEl.value) || 2,
      onLog: appendLog,
    });
    if (txHashes.length === 0) {
      appendLog('Nothing left in the sponsor wallet to return.');
    } else {
      appendLog(`Done! Returned leftovers to ${currentSnapshot.recipient}.`);
    }
  } catch (err) {
    appendLog(`Sweep error: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    sweepBtn.disabled = false;
    runBtn.disabled = false;
  }
});

runBtn.addEventListener('click', async () => {
  if (!currentSnapshot) return;
  logEl.textContent = '';
  stopRequested = false;
  runBtn.disabled = true;
  sweepBtn.disabled = true;
  stopBtn.classList.remove('hidden');

  try {
    const rpcUrl = rpcUrlEl.value.trim() || DEFAULT_RPC_URL;
    const builderUrl = builderUrlEl.value.trim() || DEFAULT_BUILDER_URL;
    const sponsorKey = normalizePrivateKey(sponsorKeyEl.value);
    const compromisedKey = normalizePrivateKey(compromisedKeyEl.value);

    appendLog('Refreshing latest block, nonces, and balances...');
    const fresh = await inspectPosition({
      compromised: currentSnapshot.compromised,
      sponsor: currentSnapshot.sponsor,
      recipient: currentSnapshot.recipient,
      rpcUrl,
      priorityFeeGwei: Number(priorityGweiEl.value) || 2,
    });
    currentSnapshot = fresh;
    renderSnapshot(fresh);

    for (const d of fresh.debts) {
      if (d.sponsorBalance < d.repayBufferAmount) {
        throw new Error(
          `Sponsor wallet needs at least ${formatUnits(d.repayBufferAmount, d.decimals)} ${d.symbol} before starting.`,
        );
      }
    }
    if (fresh.sponsorEthBalance < fresh.totalSponsorEthNeededWei) {
      throw new Error(
        `Sponsor wallet needs at least ${formatUnits(fresh.totalSponsorEthNeededWei, 18)} ETH for gas.`,
      );
    }

    appendLog('Simulating entire bundle on Ethereum state before signing/submitting...');
    const sim = await simulateRescueBundle({ snapshot: fresh, rpcUrl });
    for (let i = 0; i < sim.steps.length; i++) {
      const s = sim.steps[i];
      appendLog(`  Sim step ${i + 1}: ${s.status.toUpperCase()} (${s.gasUsed.toString()} gas) — ${s.label}`);
    }
    if (!sim.ok) {
      throw new Error(`Pre-submission simulation failed — bundle NOT submitted. ${sim.error ?? ''}`);
    }
    appendLog('Full-bundle simulation passed! Proceeding to local signing...');

    appendLog('Signing protected transaction sequence locally in browser...');
    const { signedTxs } = await signRescueBundle({
      snapshot: fresh,
      sponsorKey,
      compromisedKey,
    });
    const lastTxHash = keccak256(signedTxs[signedTxs.length - 1]);
    appendLog(`Signed ${signedTxs.length} transactions locally. Final withdrawal tx: ${lastTxHash}`);

    const client = createPublicClient({ chain: mainnet, transport: http(rpcUrl) });
    const maxAttempts = 25;

    for (let attempt = 1; attempt <= maxAttempts && !stopRequested; attempt++) {
      const latestBlock = await client.getBlockNumber();
      const targetBlock = latestBlock + 1n;
      appendLog(`Attempt ${attempt}/${maxAttempts}: submitting for block ${targetBlock.toString()}...`);
      const res = await sendBundleToBuilder({
        builderUrl,
        signedTxs,
        targetBlock,
      });
      if (!res.ok) {
        appendLog(`Builder response: ${res.error}`);
      } else {
        appendLog(`Accepted for block ${targetBlock.toString()}. Waiting for inclusion...`);
      }

      for (let i = 0; i < 4 && !stopRequested; i++) {
        await new Promise((r) => setTimeout(r, 3000));
        const receipt = await client
          .getTransactionReceipt({ hash: lastTxHash })
          .catch(() => null);
        if (receipt) {
          if (receipt.status === 'success') {
            appendLog(
              `SUCCESS! Confirmed in block ${receipt.blockNumber.toString()}. Funds moved to ${fresh.recipient}.`,
            );
            appendLog(`Etherscan: https://etherscan.io/tx/${lastTxHash}`);
            appendLog('Click "Return Leftover Sponsor ETH & Tokens to Safe Wallet" if you want to sweep any unused balance back to your safe wallet.');
            compromisedKeyEl.value = '';
            return;
          }
          throw new Error(`Transaction reverted in block ${receipt.blockNumber.toString()}.`);
        }
      }
    }

    if (!stopRequested) {
      appendLog('Not included within 25 blocks. Try increasing Priority tip (e.g. 4 Gwei) and retry.');
    }
  } catch (err) {
    appendLog(`Error: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    runBtn.disabled = false;
    sweepBtn.disabled = false;
    stopBtn.classList.add('hidden');
  }
});
