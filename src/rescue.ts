import {
  createPublicClient,
  encodeFunctionData,
  formatUnits,
  getAddress,
  http,
  isAddress,
  maxUint256,
  numberToHex,
  parseAbi,
  type Address,
  type Hex,
} from 'viem';
import { mainnet } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';

export const POSITIONS_MANAGER_ETH: Address =
  '0xbe4050a73a7Fb384c65E885a15C33461A4B20055';

export const DEFAULT_RPC_URL = 'https://ethereum-rpc.publicnode.com';
export const DEFAULT_BUILDER_URL = 'https://rpc.titanbuilder.xyz';

export const APPROVE_GAS_LIMIT = 90_000n;
export const REPAY_FOR_GAS_LIMIT = 500_000n;
export const ETH_TRANSFER_GAS_LIMIT = 21_000n;
export const ETH_TRANSFER_FALLBACK_GAS_LIMIT = 250_000n;
export const WITHDRAW_GAS_LIMIT = 750_000n;

export const POSITIONS_MANAGER_ABI = parseAbi([
  'function userCollateralAssets(address user) view returns (address[])',
  'function userDebtAssets(address user) view returns (address[])',
  'function getBalance(address user, address token) view returns (uint256 avail, uint256 holdBal)',
  'function debtShares(address user, address asset) view returns (uint256)',
  'function totalDebtShares(address asset) view returns (uint256)',
  'function astate(address asset) view returns (uint256 borrowIndexWad, uint256 cash, uint256 borrows, uint256 totalSupplied, uint256 reserves, uint256 totalSuppliedTime, uint40 lastAccrual, uint32 epoch)',
  'function repayFor(address borrower, address asset, uint256 amount)',
  'function withdraw(address user, address asset, uint256 amt, address to)',
]);

export const ERC20_ABI = parseAbi([
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function balanceOf(address owner) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function transfer(address to, uint256 amount) returns (bool)',
]);

export const ERC20_TRANSFER_GAS_LIMIT = 80_000n;

export interface EthGasEstimator {
  estimateGas(args: { account: Address; to: Address; value: bigint }): Promise<bigint>;
}

/**
 * Dynamically estimates gas for a native ETH transfer to handle EIP-2780
 * (Glamsterdam new-account state creation cost) and EIP-7702 delegated EOAs.
 * Applies a +20% safety buffer, clamps at ETH_TRANSFER_GAS_LIMIT, and falls
 * back to ETH_TRANSFER_FALLBACK_GAS_LIMIT (250,000) if estimation fails.
 */
export async function estimateEthTransferGasLimit(
  client: EthGasEstimator,
  from: Address,
  to: Address,
  value: bigint = 1n,
): Promise<bigint> {
  try {
    const estimated = await client.estimateGas({
      account: from,
      to,
      value,
    });
    if (estimated <= 0n) return ETH_TRANSFER_FALLBACK_GAS_LIMIT;
    const buffered = (estimated * 120n) / 100n;
    return buffered < ETH_TRANSFER_GAS_LIMIT ? ETH_TRANSFER_GAS_LIMIT : buffered;
  } catch {
    return ETH_TRANSFER_FALLBACK_GAS_LIMIT;
  }
}

export function computeSweepableEth(
  ethBalanceWei: bigint,
  maxFeePerGas: bigint,
  gasLimit: bigint = ETH_TRANSFER_GAS_LIMIT,
): bigint {
  const cost = gasLimit * maxFeePerGas;
  if (ethBalanceWei <= cost) return 0n;
  return ethBalanceWei - cost;
}

export interface CollateralItem {
  asset: Address;
  symbol: string;
  decimals: number;
  avail: bigint;
  hold: bigint;
}

export interface DebtItem {
  asset: Address;
  symbol: string;
  decimals: number;
  fullDebt: bigint;
  repayBufferAmount: bigint;
  sponsorBalance: bigint;
  sponsorAllowance: bigint;
}

export interface PositionSnapshot {
  compromised: Address;
  sponsor: Address;
  recipient: Address;
  blockNumber: bigint;
  baseFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  sponsorEthBalance: bigint;
  sponsorNonce: number;
  compromisedNonce: number;
  collaterals: CollateralItem[];
  debts: DebtItem[];
  gasFundingGasLimit?: bigint;
  gasFundingWei: bigint;
  sponsorGasWei: bigint;
  totalSponsorEthNeededWei: bigint;
}

export interface RescueTxSpec {
  signer: 'sponsor' | 'compromised';
  label: string;
  to: Address;
  data: Hex;
  value: bigint;
  gas: bigint;
}

/**
 * Ceiling division matching PositionsManager.sol:969:
 * Math.mulDiv(userShares, borrows, assetTotalShares, Math.Rounding.Ceil)
 */
export function computeFullDebt(
  userShares: bigint,
  borrows: bigint,
  totalShares: bigint,
): bigint {
  if (userShares <= 0n || borrows <= 0n || totalShares <= 0n) return 0n;
  return (userShares * borrows + totalShares - 1n) / totalShares;
}

/**
 * Adds a small 1% + 1000 wei buffer for per-block interest accrual.
 * PositionsManager.repayFor(..., maxUint256) pulls only the exact accrued fullDebt.
 */
export function computeRepayBuffer(fullDebt: bigint): bigint {
  if (fullDebt <= 0n) return 0n;
  return fullDebt + fullDebt / 100n + 1_000n;
}

export function computeGasFundingWei(
  withdrawCount: number,
  maxFeePerGas: bigint,
  withdrawGasLimit: bigint = WITHDRAW_GAS_LIMIT,
): bigint {
  if (withdrawCount <= 0) return 0n;
  return BigInt(withdrawCount) * withdrawGasLimit * maxFeePerGas;
}

export function normalizeAddressInput(raw: string): string {
  let cleaned = raw.replace(/[\s\u200B-\u200D\uFEFF]/g, '');
  if (/^[Oo0][Xx][0-9a-fA-F]{40}$/.test(cleaned)) {
    cleaned = `0x${cleaned.slice(2)}`;
  } else if (/^[0-9a-fA-F]{40}$/.test(cleaned)) {
    cleaned = `0x${cleaned}`;
  }
  // If all-uppercase hex (e.g. 0xABCD...), lowercase before getAddress so EIP-55 checksum is applied.
  // Preserve mixed-case strings so viem's strict EIP-55 check still catches mistyped checksummed addresses.
  if (/^0x[0-9A-F]{40}$/.test(cleaned)) {
    cleaned = cleaned.toLowerCase();
  }
  return cleaned;
}

export function parsePrefillFromHash(hash: string): {
  compromised?: Address;
  recipient?: Address;
} {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!raw) return {};
  const params = new URLSearchParams(raw);
  const out: { compromised?: Address; recipient?: Address } = {};
  const cRaw = params.get('compromised');
  if (cRaw) {
    const c = normalizeAddressInput(cRaw);
    if (isAddress(c)) out.compromised = getAddress(c);
  }
  const rRaw = params.get('recipient');
  if (rRaw) {
    const r = normalizeAddressInput(rRaw);
    if (isAddress(r)) out.recipient = getAddress(r);
  }
  return out;
}

export function validateRescueAddresses(
  compromisedRaw: string,
  sponsorRaw: string,
  recipientRaw: string,
): { compromised: Address; sponsor: Address; recipient: Address } {
  const c = normalizeAddressInput(compromisedRaw);
  const s = normalizeAddressInput(sponsorRaw);
  const r = normalizeAddressInput(recipientRaw);
  if (!isAddress(c)) {
    throw new Error('Old (compromised) wallet address is not a valid 0x address or has an invalid checksum.');
  }
  if (!isAddress(s)) {
    throw new Error('Temporary sponsor wallet address is not a valid 0x address or has an invalid checksum.');
  }
  if (!isAddress(r)) {
    throw new Error('New safe receiving wallet address is not a valid 0x address or has an invalid checksum.');
  }
  const compromised = getAddress(c);
  const sponsor = getAddress(s);
  const recipient = getAddress(r);
  if (sponsor.toLowerCase() === compromised.toLowerCase()) {
    throw new Error('Temporary sponsor wallet must be different from the old compromised wallet.');
  }
  if (recipient.toLowerCase() === compromised.toLowerCase()) {
    throw new Error('New safe receiving wallet must be different from the old compromised wallet.');
  }
  if (recipient.toLowerCase() === sponsor.toLowerCase()) {
    throw new Error(
      'Keep your new safe receiving wallet separate from the temporary sponsor wallet so your safe wallet key is never entered.',
    );
  }
  return { compromised, sponsor, recipient };
}

export function normalizePrivateKey(raw: string): Hex {
  const cleaned = raw.trim();
  const withPrefix = cleaned.startsWith('0x') ? cleaned : `0x${cleaned}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(withPrefix)) {
    throw new Error('Private key must be 64 hexadecimal characters (with or without 0x).');
  }
  return withPrefix as Hex;
}

export function buildRescueTransactions(snapshot: PositionSnapshot): RescueTxSpec[] {
  const txs: RescueTxSpec[] = [];

  for (const debt of snapshot.debts) {
    if (debt.fullDebt <= 0n) continue;
    if (debt.sponsorAllowance < debt.repayBufferAmount) {
      txs.push({
        signer: 'sponsor',
        label: `Approve ${debt.symbol} for loan repayment`,
        to: debt.asset,
        data: encodeFunctionData({
          abi: ERC20_ABI,
          functionName: 'approve',
          args: [POSITIONS_MANAGER_ETH, debt.repayBufferAmount],
        }),
        value: 0n,
        gas: APPROVE_GAS_LIMIT,
      });
    }
    txs.push({
      signer: 'sponsor',
      label: `Repay full ${debt.symbol} loan on behalf of old wallet`,
      to: POSITIONS_MANAGER_ETH,
      data: encodeFunctionData({
        abi: POSITIONS_MANAGER_ABI,
        functionName: 'repayFor',
        args: [snapshot.compromised, debt.asset, maxUint256],
      }),
      value: 0n,
      gas: REPAY_FOR_GAS_LIMIT,
    });
  }

  const withdrawable = snapshot.collaterals.filter((c) => c.avail > 0n);
  if (withdrawable.length === 0) {
    return txs;
  }

  const gasFundingGasLimit =
    snapshot.gasFundingGasLimit && snapshot.gasFundingGasLimit > 0n
      ? snapshot.gasFundingGasLimit
      : ETH_TRANSFER_FALLBACK_GAS_LIMIT;

  txs.push({
    signer: 'sponsor',
    label: `Send exact gas ETH (${formatUnits(snapshot.gasFundingWei, 18)} ETH) for withdrawal`,
    to: snapshot.compromised,
    data: '0x',
    value: snapshot.gasFundingWei,
    gas: gasFundingGasLimit,
  });

  for (const col of withdrawable) {
    txs.push({
      signer: 'compromised',
      label: `Withdraw ${formatUnits(col.avail, col.decimals)} ${col.symbol} directly to new wallet`,
      to: POSITIONS_MANAGER_ETH,
      data: encodeFunctionData({
        abi: POSITIONS_MANAGER_ABI,
        functionName: 'withdraw',
        args: [snapshot.compromised, col.asset, col.avail, snapshot.recipient],
      }),
      value: 0n,
      gas: WITHDRAW_GAS_LIMIT,
    });
  }

  return txs;
}

export async function inspectPosition(params: {
  compromised: Address;
  sponsor: Address;
  recipient: Address;
  rpcUrl?: string;
  priorityFeeGwei?: number;
}): Promise<PositionSnapshot> {
  const client = createPublicClient({
    chain: mainnet,
    transport: http(params.rpcUrl || DEFAULT_RPC_URL),
  });

  const [
    block,
    collateralAssets,
    debtAssets,
    sponsorEthBalance,
    sponsorNonce,
    compromisedNonce,
  ] = await Promise.all([
    client.getBlock({ blockTag: 'latest' }),
    client.readContract({
      address: POSITIONS_MANAGER_ETH,
      abi: POSITIONS_MANAGER_ABI,
      functionName: 'userCollateralAssets',
      args: [params.compromised],
    }),
    client.readContract({
      address: POSITIONS_MANAGER_ETH,
      abi: POSITIONS_MANAGER_ABI,
      functionName: 'userDebtAssets',
      args: [params.compromised],
    }),
    client.getBalance({ address: params.sponsor }),
    client.getTransactionCount({ address: params.sponsor, blockTag: 'latest' }),
    client.getTransactionCount({ address: params.compromised, blockTag: 'latest' }),
  ]);

  const baseFeePerGas = block.baseFeePerGas ?? 1_000_000_000n;
  const priorityGwei = params.priorityFeeGwei ?? 2;
  const maxPriorityFeePerGas = BigInt(Math.max(1, Math.round(priorityGwei * 1000))) * 1_000_000n;
  // 2x base fee + priority fee gives strong inclusion headroom across several blocks.
  const maxFeePerGas = baseFeePerGas * 2n + maxPriorityFeePerGas;

  const collaterals: CollateralItem[] = await Promise.all(
    collateralAssets.map(async (asset) => {
      const [[avail, hold], symbol, decimals] = await Promise.all([
        client.readContract({
          address: POSITIONS_MANAGER_ETH,
          abi: POSITIONS_MANAGER_ABI,
          functionName: 'getBalance',
          args: [params.compromised, asset],
        }),
        client.readContract({ address: asset, abi: ERC20_ABI, functionName: 'symbol' }).catch(() => asset.slice(0, 8)),
        client.readContract({ address: asset, abi: ERC20_ABI, functionName: 'decimals' }).catch(() => 18),
      ]);
      return { asset: getAddress(asset), symbol, decimals: Number(decimals), avail, hold };
    }),
  );

  const debts: DebtItem[] = await Promise.all(
    debtAssets.map(async (asset) => {
      const [userShares, totalShares, assetState, symbol, decimals, sponsorBalance, sponsorAllowance] =
        await Promise.all([
          client.readContract({
            address: POSITIONS_MANAGER_ETH,
            abi: POSITIONS_MANAGER_ABI,
            functionName: 'debtShares',
            args: [params.compromised, asset],
          }),
          client.readContract({
            address: POSITIONS_MANAGER_ETH,
            abi: POSITIONS_MANAGER_ABI,
            functionName: 'totalDebtShares',
            args: [asset],
          }),
          client.readContract({
            address: POSITIONS_MANAGER_ETH,
            abi: POSITIONS_MANAGER_ABI,
            functionName: 'astate',
            args: [asset],
          }),
          client.readContract({ address: asset, abi: ERC20_ABI, functionName: 'symbol' }).catch(() => asset.slice(0, 8)),
          client.readContract({ address: asset, abi: ERC20_ABI, functionName: 'decimals' }).catch(() => 6),
          client.readContract({
            address: asset,
            abi: ERC20_ABI,
            functionName: 'balanceOf',
            args: [params.sponsor],
          }),
          client.readContract({
            address: asset,
            abi: ERC20_ABI,
            functionName: 'allowance',
            args: [params.sponsor, POSITIONS_MANAGER_ETH],
          }),
        ]);
      const borrows = assetState[2];
      const fullDebt = computeFullDebt(userShares, borrows, totalShares);
      return {
        asset: getAddress(asset),
        symbol,
        decimals: Number(decimals),
        fullDebt,
        repayBufferAmount: computeRepayBuffer(fullDebt),
        sponsorBalance,
        sponsorAllowance,
      };
    }),
  );

  const withdrawableCount = collaterals.filter((c) => c.avail > 0n).length;
  const gasFundingWei = computeGasFundingWei(withdrawableCount, maxFeePerGas);
  const gasFundingGasLimit =
    withdrawableCount > 0
      ? await estimateEthTransferGasLimit(client, params.sponsor, params.compromised, 1n)
      : 0n;

  let sponsorGasUnits = withdrawableCount > 0 ? gasFundingGasLimit : 0n;
  for (const d of debts) {
    if (d.fullDebt <= 0n) continue;
    if (d.sponsorAllowance < d.repayBufferAmount) sponsorGasUnits += APPROVE_GAS_LIMIT;
    sponsorGasUnits += REPAY_FOR_GAS_LIMIT;
  }
  const sponsorGasWei = sponsorGasUnits * maxFeePerGas;

  return {
    compromised: params.compromised,
    sponsor: params.sponsor,
    recipient: params.recipient,
    blockNumber: block.number,
    baseFeePerGas,
    maxPriorityFeePerGas,
    maxFeePerGas,
    sponsorEthBalance,
    sponsorNonce,
    compromisedNonce,
    collaterals,
    debts,
    gasFundingGasLimit,
    gasFundingWei,
    sponsorGasWei,
    totalSponsorEthNeededWei: gasFundingWei + sponsorGasWei,
  };
}

export async function signRescueBundle(params: {
  snapshot: PositionSnapshot;
  sponsorKey: Hex;
  compromisedKey: Hex;
}): Promise<{ signedTxs: Hex[]; txSpecs: RescueTxSpec[] }> {
  const sponsorAccount = privateKeyToAccount(params.sponsorKey);
  const compromisedAccount = privateKeyToAccount(params.compromisedKey);

  if (sponsorAccount.address.toLowerCase() !== params.snapshot.sponsor.toLowerCase()) {
    throw new Error(
      `New wallet key does not match ${params.snapshot.sponsor} (got ${sponsorAccount.address}).`,
    );
  }
  if (compromisedAccount.address.toLowerCase() !== params.snapshot.compromised.toLowerCase()) {
    throw new Error(
      `Old wallet key does not match ${params.snapshot.compromised} (got ${compromisedAccount.address}).`,
    );
  }

  const txSpecs = buildRescueTransactions(params.snapshot);
  let sNonce = params.snapshot.sponsorNonce;
  let cNonce = params.snapshot.compromisedNonce;
  const signedTxs: Hex[] = [];

  for (const spec of txSpecs) {
    const account = spec.signer === 'sponsor' ? sponsorAccount : compromisedAccount;
    const nonce = spec.signer === 'sponsor' ? sNonce++ : cNonce++;
    const signed = await account.signTransaction({
      chainId: mainnet.id,
      type: 'eip1559',
      nonce,
      to: spec.to,
      data: spec.data,
      value: spec.value,
      gas: spec.gas,
      maxFeePerGas: params.snapshot.maxFeePerGas,
      maxPriorityFeePerGas: params.snapshot.maxPriorityFeePerGas,
    });
    signedTxs.push(signed);
  }

  return { signedTxs, txSpecs };
}

export interface SimulationStepResult {
  label: string;
  status: 'success' | 'reverted';
  gasUsed: bigint;
  error?: string;
}

export interface BundleSimulationResult {
  ok: boolean;
  steps: SimulationStepResult[];
  error?: string;
}

/**
 * Simulates the entire ordered rescue sequence sequentially inside a single
 * Ethereum block using standard `eth_simulateV1` before any bundle is submitted.
 */
export async function simulateRescueBundle(params: {
  snapshot: PositionSnapshot;
  rpcUrl?: string;
}): Promise<BundleSimulationResult> {
  const txSpecs = buildRescueTransactions(params.snapshot);
  if (txSpecs.length === 0) {
    return { ok: false, steps: [], error: 'Nothing to simulate.' };
  }

  const calls = txSpecs.map((spec) => ({
    from: spec.signer === 'sponsor' ? params.snapshot.sponsor : params.snapshot.compromised,
    to: spec.to,
    data: spec.data,
    value: numberToHex(spec.value),
    gas: numberToHex(spec.gas),
    maxFeePerGas: numberToHex(params.snapshot.maxFeePerGas),
    maxPriorityFeePerGas: numberToHex(params.snapshot.maxPriorityFeePerGas),
  }));

  const res = await fetch(params.rpcUrl || DEFAULT_RPC_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_simulateV1',
      params: [
        {
          blockStateCalls: [{ calls }],
          validation: true,
        },
        'latest',
      ],
    }),
  });

  const json = (await res.json().catch(() => null)) as
    | {
        result?: Array<{
          calls?: Array<{
            status?: string;
            gasUsed?: string;
            error?: { message?: string; data?: string };
          }>;
        }>;
        error?: { message?: string };
      }
    | null;

  if (!res.ok || json?.error) {
    return {
      ok: false,
      steps: [],
      error: json?.error?.message ?? `Simulation RPC HTTP ${res.status}`,
    };
  }

  const simCalls = json?.result?.[0]?.calls;
  if (!simCalls || simCalls.length !== txSpecs.length) {
    return {
      ok: false,
      steps: [],
      error: `Unexpected simulation response length (got ${simCalls?.length ?? 0}, expected ${txSpecs.length}).`,
    };
  }

  const steps: SimulationStepResult[] = simCalls.map((call, idx) => {
    const ok = call.status === '0x1';
    const gasUsed = call.gasUsed ? BigInt(call.gasUsed) : 0n;
    const errMsg = call.error?.message ?? (ok ? undefined : 'Transaction reverted in simulation');
    return {
      label: txSpecs[idx].label,
      status: ok ? 'success' : 'reverted',
      gasUsed,
      error: errMsg,
    };
  });

  const failedIdx = steps.findIndex((s) => s.status !== 'success');
  if (failedIdx !== -1) {
    const failed = steps[failedIdx];
    return {
      ok: false,
      steps,
      error: `Step ${failedIdx + 1} (${failed.label}) failed in simulation: ${failed.error}`,
    };
  }

  return { ok: true, steps };
}

export async function sendBundleToBuilder(params: {
  builderUrl: string;
  signedTxs: Hex[];
  targetBlock: bigint;
}): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  const res = await fetch(params.builderUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_sendBundle',
      params: [
        {
          txs: params.signedTxs,
          blockNumber: numberToHex(params.targetBlock),
        },
      ],
    }),
  });
  const json = (await res.json().catch(() => null)) as
    | { result?: unknown; error?: { message?: string } }
    | null;
  if (!res.ok || json?.error) {
    return {
      ok: false,
      error: json?.error?.message ?? `HTTP ${res.status}`,
    };
  }
  return { ok: true, result: json?.result };
}

export async function sweepSponsorLeftovers(params: {
  sponsorKey: Hex;
  recipient: Address;
  tokenAssets: Address[];
  rpcUrl?: string;
  priorityFeeGwei?: number;
  onLog?: (msg: string) => void;
}): Promise<{ txHashes: Hex[] }> {
  const log = params.onLog ?? (() => {});
  const account = privateKeyToAccount(params.sponsorKey);
  const client = createPublicClient({
    chain: mainnet,
    transport: http(params.rpcUrl || DEFAULT_RPC_URL),
  });

  const txHashes: Hex[] = [];
  const block = await client.getBlock({ blockTag: 'latest' });
  const baseFee = block.baseFeePerGas ?? 1_000_000_000n;
  const priorityGwei = params.priorityFeeGwei ?? 1.5;
  const maxPriorityFeePerGas = BigInt(Math.max(1, Math.round(priorityGwei * 1000))) * 1_000_000n;
  const maxFeePerGas = baseFee * 2n + maxPriorityFeePerGas;

  let nonce = await client.getTransactionCount({ address: account.address, blockTag: 'latest' });

  // 1. Return any leftover ERC-20 tokens (e.g., unused ftUSD buffer)
  const uniqueTokens = Array.from(new Set(params.tokenAssets.map((a) => getAddress(a))));
  for (const token of uniqueTokens) {
    const [bal, symbol, decimals] = await Promise.all([
      client.readContract({
        address: token,
        abi: ERC20_ABI,
        functionName: 'balanceOf',
        args: [account.address],
      }),
      client.readContract({ address: token, abi: ERC20_ABI, functionName: 'symbol' }).catch(() => token.slice(0, 8)),
      client.readContract({ address: token, abi: ERC20_ABI, functionName: 'decimals' }).catch(() => 18),
    ]);
    if (bal <= 0n) continue;
    log(`Returning ${formatUnits(bal, Number(decimals))} ${symbol} to ${params.recipient}...`);
    const signed = await account.signTransaction({
      chainId: mainnet.id,
      type: 'eip1559',
      nonce: nonce++,
      to: token,
      data: encodeFunctionData({
        abi: ERC20_ABI,
        functionName: 'transfer',
        args: [params.recipient, bal],
      }),
      value: 0n,
      gas: ERC20_TRANSFER_GAS_LIMIT,
      maxFeePerGas,
      maxPriorityFeePerGas,
    });
    const hash = await client.sendRawTransaction({ serializedTransaction: signed });
    txHashes.push(hash);
    log(`Sent ${symbol} return tx: ${hash}`);
    const tokenReceipt = await client.waitForTransactionReceipt({ hash });
    if (tokenReceipt.status !== 'success') {
      throw new Error(`${symbol} return transaction reverted (tx: ${hash}).`);
    }
  }

  // 2. Return any leftover ETH after token transfers settle
  const ethBal = await client.getBalance({ address: account.address });
  const latestBlock = await client.getBlock({ blockTag: 'latest' });
  const ethMaxFee = (latestBlock.baseFeePerGas ?? baseFee) * 2n + maxPriorityFeePerGas;
  const ethTransferGasLimit =
    ethBal > 0n
      ? await estimateEthTransferGasLimit(client, account.address, params.recipient, 1n)
      : ETH_TRANSFER_GAS_LIMIT;
  const sweepWei = computeSweepableEth(ethBal, ethMaxFee, ethTransferGasLimit);
  if (sweepWei > 0n) {
    log(`Returning ${formatUnits(sweepWei, 18).slice(0, 8)} ETH to ${params.recipient}...`);
    const signed = await account.signTransaction({
      chainId: mainnet.id,
      type: 'eip1559',
      nonce,
      to: params.recipient,
      data: '0x',
      value: sweepWei,
      gas: ethTransferGasLimit,
      maxFeePerGas: ethMaxFee,
      maxPriorityFeePerGas,
    });
    const hash = await client.sendRawTransaction({ serializedTransaction: signed });
    txHashes.push(hash);
    log(`Sent ETH return tx: ${hash}`);
    const ethReceipt = await client.waitForTransactionReceipt({ hash });
    if (ethReceipt.status !== 'success') {
      throw new Error(`ETH return transaction reverted (tx: ${hash}).`);
    }
  } else {
    log('No leftover ETH above gas cost to return.');
  }

  return { txHashes };
}
