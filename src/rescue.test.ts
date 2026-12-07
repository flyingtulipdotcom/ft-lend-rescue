import { describe, expect, it, vi } from 'vitest';
import { decodeFunctionData, maxUint256, parseTransaction, type Address, type Hex } from 'viem';
import {
  APPROVE_GAS_LIMIT,
  buildRescueTransactions,
  computeFullDebt,
  computeGasFundingWei,
  computeRepayBuffer,
  computeSweepableEth,
  ERC20_ABI,
  estimateEthTransferGasLimit,
  ETH_TRANSFER_FALLBACK_GAS_LIMIT,
  ETH_TRANSFER_GAS_LIMIT,
  normalizePrivateKey,
  parsePrefillFromHash,
  POSITIONS_MANAGER_ABI,
  POSITIONS_MANAGER_ETH,
  REPAY_FOR_GAS_LIMIT,
  signRescueBundle,
  simulateRescueBundle,
  sweepSponsorLeftovers,
  validateRescueAddresses,
  WITHDRAW_GAS_LIMIT,
  type PositionSnapshot,
} from './rescue';

const COMPROMISED: Address = '0x1111111111111111111111111111111111111111';
const SPONSOR: Address = '0x2222222222222222222222222222222222222222';
const RECIPIENT: Address = '0x3333333333333333333333333333333333333333';
const FTUSD: Address = '0xF7D85EC4E7710f71992752eac2111312e73E9C9C';
const FT: Address = '0x5DD1A7A369e8273371d2DBf9d83356057088082c';
const WETH: Address = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';

describe('ft-lend-rescue core logic', () => {
  it('computes ceiling full debt matching PositionsManager.sol', () => {
    expect(computeFullDebt(0n, 1000n, 1000n)).toBe(0n);
    expect(computeFullDebt(100n, 1000n, 1000n)).toBe(100n);
    // 1 * 10 / 3 = 3.333... -> ceil = 4
    expect(computeFullDebt(1n, 10n, 3n)).toBe(4n);
  });

  it('enforces three distinct addresses so the safe receiving wallet is never the sponsor', () => {
    expect(() => validateRescueAddresses(COMPROMISED, COMPROMISED, RECIPIENT)).toThrow();
    expect(() => validateRescueAddresses(COMPROMISED, SPONSOR, COMPROMISED)).toThrow();
    expect(() => validateRescueAddresses(COMPROMISED, SPONSOR, SPONSOR)).toThrow();
    expect(() => validateRescueAddresses(COMPROMISED, SPONSOR, '')).toThrow();
    const ok = validateRescueAddresses(COMPROMISED, SPONSOR, RECIPIENT);
    expect(ok.recipient).toBe(RECIPIENT);

    // Auto-formats Ox typo, whitespace, uppercase 0X, and all-lowercase/all-uppercase via EIP-55 getAddress
    const formatted = validateRescueAddresses(
      '  0X1111111111111111111111111111111111111111 ',
      '2222222222222222222222222222222222222222',
      'Oxabcdefabcdefabcdefabcdefabcdefabcdefabcd',
    );
    expect(formatted.compromised).toBe(COMPROMISED);
    expect(formatted.sponsor).toBe(SPONSOR);
    expect(formatted.recipient).toBe('0xABcdEFABcdEFabcdEfAbCdefabcdeFABcDEFabCD');

    // Still rejects invalid mixed-case EIP-55 checksums
    expect(() =>
      validateRescueAddresses(
        COMPROMISED,
        SPONSOR,
        '0xabcdefABCDEFabcdefabcdefabcdefabcdefabcd',
      ),
    ).toThrow();
  });

  it('parses and checksums validated prefill addresses from URL fragment', () => {
    const parsed = parsePrefillFromHash(
      `#compromised=${COMPROMISED.toLowerCase()}&recipient=Oxabcdefabcdefabcdefabcdefabcdefabcdefabcd&sponsor=${SPONSOR}`,
    );
    expect(parsed.compromised).toBe(COMPROMISED);
    expect(parsed.recipient).toBe('0xABcdEFABcdEFabcdEfAbCdefabcdeFABcDEFabCD');
    // Invalid values are silently ignored
    expect(parsePrefillFromHash('#compromised=notanaddress&recipient=0x123')).toEqual({});
  });

  it('builds exact ordered rescue transactions (approve -> repayFor(maxUint256) -> gas -> withdraw(exactAvail, recipient))', () => {
    const fullDebt = 221_746_900n;
    const repayBufferAmount = computeRepayBuffer(fullDebt);
    const maxFeePerGas = 20_000_000_000n;
    const gasFundingWei = computeGasFundingWei(2, maxFeePerGas);

    const snapshot: PositionSnapshot = {
      compromised: COMPROMISED,
      sponsor: SPONSOR,
      recipient: RECIPIENT,
      blockNumber: 22_000_000n,
      baseFeePerGas: 9_000_000_000n,
      maxPriorityFeePerGas: 2_000_000_000n,
      maxFeePerGas,
      sponsorEthBalance: 100_000_000_000_000_000n,
      sponsorNonce: 7,
      compromisedNonce: 42,
      collaterals: [
        { asset: FT, symbol: 'FT', decimals: 18, avail: 6065_231800000000000000n, hold: 0n },
        { asset: WETH, symbol: 'WETH', decimals: 18, avail: 137700000000000000n, hold: 0n },
      ],
      debts: [
        {
          asset: FTUSD,
          symbol: 'ftUSD',
          decimals: 6,
          fullDebt,
          repayBufferAmount,
          sponsorBalance: 300_000_000n,
          sponsorAllowance: 0n,
        },
      ],
      gasFundingWei,
      sponsorGasWei: (APPROVE_GAS_LIMIT + REPAY_FOR_GAS_LIMIT + ETH_TRANSFER_GAS_LIMIT) * maxFeePerGas,
      totalSponsorEthNeededWei:
        gasFundingWei + (APPROVE_GAS_LIMIT + REPAY_FOR_GAS_LIMIT + ETH_TRANSFER_GAS_LIMIT) * maxFeePerGas,
    };

    const txs = buildRescueTransactions(snapshot);
    expect(txs).toHaveLength(5);

    // 1. Bounded approve
    expect(txs[0].signer).toBe('sponsor');
    expect(txs[0].to).toBe(FTUSD);
    const dec0 = decodeFunctionData({ abi: ERC20_ABI, data: txs[0].data });
    expect(dec0.functionName).toBe('approve');
    expect(dec0.args).toEqual([POSITIONS_MANAGER_ETH, repayBufferAmount]);

    // 2. repayFor with maxUint256
    expect(txs[1].signer).toBe('sponsor');
    expect(txs[1].to).toBe(POSITIONS_MANAGER_ETH);
    const dec1 = decodeFunctionData({ abi: POSITIONS_MANAGER_ABI, data: txs[1].data });
    expect(dec1.functionName).toBe('repayFor');
    expect(dec1.args).toEqual([COMPROMISED, FTUSD, maxUint256]);

    // 3. Exact gas funding to compromised
    expect(txs[2].signer).toBe('sponsor');
    expect(txs[2].to).toBe(COMPROMISED);
    expect(txs[2].value).toBe(2n * WITHDRAW_GAS_LIMIT * maxFeePerGas);

    // 4 & 5. Direct withdraw(user, asset, exactAvail, recipient)
    expect(txs[3].signer).toBe('compromised');
    const dec3 = decodeFunctionData({ abi: POSITIONS_MANAGER_ABI, data: txs[3].data });
    expect(dec3.functionName).toBe('withdraw');
    expect(dec3.args).toEqual([COMPROMISED, FT, 6065_231800000000000000n, RECIPIENT]);

    expect(txs[4].signer).toBe('compromised');
    const dec4 = decodeFunctionData({ abi: POSITIONS_MANAGER_ABI, data: txs[4].data });
    expect(dec4.functionName).toBe('withdraw');
    expect(dec4.args).toEqual([COMPROMISED, WETH, 137700000000000000n, RECIPIENT]);
  });

  it('signs EIP-1559 rescue bundle locally and rejects mismatched keys', async () => {
    const sponsorKey = normalizePrivateKey(
      '0x0000000000000000000000000000000000000000000000000000000000000001',
    );
    const compromisedKey = normalizePrivateKey(
      '0x0000000000000000000000000000000000000000000000000000000000000002',
    );
    const snapshot: PositionSnapshot = {
      compromised: '0x2B5AD5c4795c026514f8317c7a215E218DcCD6cF',
      sponsor: '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf',
      recipient: RECIPIENT,
      blockNumber: 22_000_000n,
      baseFeePerGas: 10_000_000_000n,
      maxPriorityFeePerGas: 2_000_000_000n,
      maxFeePerGas: 22_000_000_000n,
      sponsorEthBalance: 100_000_000_000_000_000n,
      sponsorNonce: 1,
      compromisedNonce: 3,
      collaterals: [{ asset: FT, symbol: 'FT', decimals: 18, avail: 100n, hold: 0n }],
      debts: [],
      gasFundingWei: computeGasFundingWei(1, 22_000_000_000n),
      sponsorGasWei: ETH_TRANSFER_GAS_LIMIT * 22_000_000_000n,
      totalSponsorEthNeededWei: computeGasFundingWei(1, 22_000_000_000n) + ETH_TRANSFER_GAS_LIMIT * 22_000_000_000n,
    };

    const { signedTxs } = await signRescueBundle({ snapshot, sponsorKey, compromisedKey });
    expect(signedTxs).toHaveLength(2);
    expect(signedTxs[0].startsWith('0x02')).toBe(true);
    expect(signedTxs[1].startsWith('0x02')).toBe(true);

    // Mismatched keys must be rejected
    await expect(
      signRescueBundle({ snapshot, sponsorKey: compromisedKey, compromisedKey: sponsorKey }),
    ).rejects.toThrow();
  });

  it('computes sweepable ETH safely without underflow', () => {
    // Balance below gas cost -> 0
    expect(computeSweepableEth(100_000n, 20_000_000_000n, 21_000n)).toBe(0n);
    // Balance above gas cost -> exact remainder
    const cost = 21_000n * 20_000_000_000n;
    expect(computeSweepableEth(cost + 12345n, 20_000_000_000n, 21_000n)).toBe(12345n);

    // EIP-2780 new-account gas (204,600) and fallback gas (250,000)
    const maxFee = 20_000_000_000n;
    const eip2780Cost = 204_600n * maxFee;
    expect(computeSweepableEth(eip2780Cost, maxFee, 204_600n)).toBe(0n);
    expect(computeSweepableEth(eip2780Cost + 5_000n, maxFee, 204_600n)).toBe(5_000n);

    const fallbackCost = ETH_TRANSFER_FALLBACK_GAS_LIMIT * maxFee;
    expect(computeSweepableEth(fallbackCost - 1n, maxFee, ETH_TRANSFER_FALLBACK_GAS_LIMIT)).toBe(0n);
    expect(computeSweepableEth(fallbackCost + 99_999n, maxFee, ETH_TRANSFER_FALLBACK_GAS_LIMIT)).toBe(99_999n);
  });

  it('estimates ETH transfer gas limit with +20% buffer, 21k floor, value=1n, and 250k fallback', async () => {
    // Normal EOA transfer (21,000 -> +20% = 25,200) and default value=1n
    const normalEstimate = vi.fn(async () => 21_000n);
    const normalLimit = await estimateEthTransferGasLimit(
      { estimateGas: normalEstimate },
      SPONSOR,
      RECIPIENT,
    );
    expect(normalEstimate).toHaveBeenCalledWith({
      account: SPONSOR,
      to: RECIPIENT,
      value: 1n,
    });
    expect(normalLimit).toBe(25_200n);

    // EIP-2780 new-account transfer (204,600 -> +20% = 245,520)
    const newAccountEstimate = vi.fn(async () => 204_600n);
    const newAccountLimit = await estimateEthTransferGasLimit(
      { estimateGas: newAccountEstimate },
      SPONSOR,
      RECIPIENT,
      1n,
    );
    expect(newAccountEstimate).toHaveBeenCalledWith({
      account: SPONSOR,
      to: RECIPIENT,
      value: 1n,
    });
    expect(newAccountLimit).toBe(245_520n);

    // Small estimate clamps to minimum ETH_TRANSFER_GAS_LIMIT (21,000)
    const lowLimit = await estimateEthTransferGasLimit(
      { estimateGas: async () => 10_000n },
      SPONSOR,
      RECIPIENT,
      1n,
    );
    expect(lowLimit).toBe(ETH_TRANSFER_GAS_LIMIT);

    // RPC error falls back cleanly to 250,000 (above EIP-2780's 204,600)
    const fallbackLimit = await estimateEthTransferGasLimit(
      {
        estimateGas: async () => {
          throw new Error('execution reverted');
        },
      },
      SPONSOR,
      RECIPIENT,
      1n,
    );
    expect(fallbackLimit).toBe(ETH_TRANSFER_FALLBACK_GAS_LIMIT);
    expect(fallbackLimit).toBe(250_000n);
  });

  it('uses snapshot.gasFundingGasLimit or 250k fallback for sponsor -> compromised gas funding tx', () => {
    const baseSnapshot: PositionSnapshot = {
      compromised: COMPROMISED,
      sponsor: SPONSOR,
      recipient: RECIPIENT,
      blockNumber: 22_000_000n,
      baseFeePerGas: 1_000_000_000n,
      maxPriorityFeePerGas: 2_000_000_000n,
      maxFeePerGas: 4_000_000_000n,
      sponsorEthBalance: 100_000_000_000_000_000n,
      sponsorNonce: 0,
      compromisedNonce: 0,
      collaterals: [{ asset: WETH, symbol: 'WETH', decimals: 18, avail: 100n, hold: 0n }],
      debts: [],
      gasFundingWei: computeGasFundingWei(1, 4_000_000_000n),
      sponsorGasWei: ETH_TRANSFER_FALLBACK_GAS_LIMIT * 4_000_000_000n,
      totalSponsorEthNeededWei:
        computeGasFundingWei(1, 4_000_000_000n) + ETH_TRANSFER_FALLBACK_GAS_LIMIT * 4_000_000_000n,
    };

    // Omitted gasFundingGasLimit -> falls back to 250,000n
    const fallbackTxs = buildRescueTransactions(baseSnapshot);
    expect(fallbackTxs[0].gas).toBe(ETH_TRANSFER_FALLBACK_GAS_LIMIT);

    // Explicit gasFundingGasLimit (e.g., EIP-7702 delegated compromised EOA) -> uses it
    const dynamicTxs = buildRescueTransactions({
      ...baseSnapshot,
      gasFundingGasLimit: 65_000n,
    });
    expect(dynamicTxs[0].gas).toBe(65_000n);
  });

  it('sweeps leftover ETH with dynamic EIP-2780 gas estimation and rejects reverted receipts', async () => {
    const sponsorKey = normalizePrivateKey(
      '0x0000000000000000000000000000000000000000000000000000000000000001',
    );
    const txHash: Hex = `0x${'ab'.repeat(32)}`;
    const baseFee = 10_000_000_000n; // 10 gwei
    const priorityFee = 2_000_000_000n; // 2 gwei
    const ethMaxFee = baseFee * 2n + priorityFee; // 22 gwei
    const ethBal = 1_000_000_000_000_000_000n; // 1 ETH

    let estimateGasCall: { from?: string; to?: string; value?: string } | undefined;
    let sentRawTx: Hex | undefined;

    const makeRpcMock = (receiptStatus: '0x1' | '0x0', tokenBalHex?: Hex) =>
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          id: number;
          method: string;
          params?: unknown[];
        };
        const respond = (result: unknown) =>
          new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), { status: 200 });

        switch (body.method) {
          case 'eth_getBlockByNumber':
            return respond({
              number: '0x14fb1e0',
              baseFeePerGas: `0x${baseFee.toString(16)}`,
              hash: `0x${'11'.repeat(32)}`,
              transactions: [],
            });
          case 'eth_getTransactionCount':
            return respond('0x5');
          case 'eth_call': {
            const callObj = (body.params?.[0] ?? {}) as { data?: string };
            // balanceOf(address) selector 0x70a08231
            if (callObj.data?.startsWith('0x70a08231')) {
              return respond(tokenBalHex ?? `0x${'0'.repeat(64)}`);
            }
            // decimals() selector 0x313ce567
            if (callObj.data?.startsWith('0x313ce567')) {
              return respond(`0x${'0'.repeat(62)}06`);
            }
            // symbol() selector 0x95d89b41 -> ABI-encoded "ftUSD"
            return respond(
              '0x000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000056674555344000000000000000000000000000000000000000000000000000000',
            );
          }
          case 'eth_getBalance':
            return respond(`0x${ethBal.toString(16)}`);
          case 'eth_estimateGas':
            estimateGasCall = body.params?.[0] as { from?: string; to?: string; value?: string };
            // Simulate EIP-2780 new-account gas estimate (204,600)
            return respond(`0x${(204_600n).toString(16)}`);
          case 'eth_sendRawTransaction':
            sentRawTx = body.params?.[0] as Hex;
            return respond(txHash);
          case 'eth_getTransactionReceipt':
            return respond({
              transactionHash: txHash,
              blockHash: `0x${'22'.repeat(32)}`,
              blockNumber: '0x14fb1e1',
              transactionIndex: '0x0',
              from: '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf',
              to: RECIPIENT,
              cumulativeGasUsed: '0x31f38',
              gasUsed: '0x31f38',
              effectiveGasPrice: `0x${ethMaxFee.toString(16)}`,
              logs: [],
              logsBloom: `0x${'00'.repeat(256)}`,
              status: receiptStatus,
              type: '0x2',
            });
          default:
            return respond(null);
        }
      });

    // 1. Success path: verifies value: 0x1 passed to eth_estimateGas and signed tx uses 245,520 gas
    let spy = makeRpcMock('0x1');
    try {
      const res = await sweepSponsorLeftovers({
        sponsorKey,
        recipient: RECIPIENT,
        tokenAssets: [],
        rpcUrl: 'https://rpc.test',
        priorityFeeGwei: 2,
      });
      expect(res.txHashes).toEqual([txHash]);
      expect(estimateGasCall?.to?.toLowerCase()).toBe(RECIPIENT.toLowerCase());
      expect(estimateGasCall?.value).toBe('0x1');

      expect(sentRawTx).toBeDefined();
      const parsed = parseTransaction(sentRawTx!);
      const expectedGasLimit = (204_600n * 120n) / 100n; // 245,520n
      expect(parsed.gas).toBe(expectedGasLimit);
      expect(parsed.value).toBe(ethBal - expectedGasLimit * ethMaxFee);
    } finally {
      spy.mockRestore();
    }

    // 2. Reverted ETH sweep receipt must throw with tx hash
    spy = makeRpcMock('0x0');
    try {
      await expect(
        sweepSponsorLeftovers({
          sponsorKey,
          recipient: RECIPIENT,
          tokenAssets: [],
          rpcUrl: 'https://rpc.test',
          priorityFeeGwei: 2,
        }),
      ).rejects.toThrow(txHash);
    } finally {
      spy.mockRestore();
    }

    // 3. Reverted ERC-20 sweep receipt must throw with tx hash
    const nonZeroTokenBal = `0x${'0'.repeat(62)}64` as Hex; // 100
    spy = makeRpcMock('0x0', nonZeroTokenBal);
    try {
      await expect(
        sweepSponsorLeftovers({
          sponsorKey,
          recipient: RECIPIENT,
          tokenAssets: [FTUSD],
          rpcUrl: 'https://rpc.test',
          priorityFeeGwei: 2,
        }),
      ).rejects.toThrow(txHash);
    } finally {
      spy.mockRestore();
    }
  });

  it('uses >= 750k gas limit for withdrawals and gates submission via eth_simulateV1', async () => {
    expect(WITHDRAW_GAS_LIMIT).toBeGreaterThanOrEqual(750_000n);
    expect(REPAY_FOR_GAS_LIMIT).toBeGreaterThanOrEqual(500_000n);

    const snapshot: PositionSnapshot = {
      compromised: COMPROMISED,
      sponsor: SPONSOR,
      recipient: RECIPIENT,
      blockNumber: 22_000_000n,
      baseFeePerGas: 1_000_000_000n,
      maxPriorityFeePerGas: 2_000_000_000n,
      maxFeePerGas: 4_000_000_000n,
      sponsorEthBalance: 100_000_000_000_000_000n,
      sponsorNonce: 0,
      compromisedNonce: 0,
      collaterals: [{ asset: WETH, symbol: 'WETH', decimals: 18, avail: 100n, hold: 0n }],
      debts: [],
      gasFundingWei: computeGasFundingWei(1, 4_000_000_000n),
      sponsorGasWei: ETH_TRANSFER_GAS_LIMIT * 4_000_000_000n,
      totalSponsorEthNeededWei: computeGasFundingWei(1, 4_000_000_000n) + ETH_TRANSFER_GAS_LIMIT * 4_000_000_000n,
    };

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: [
            {
              calls: [
                { status: '0x1', gasUsed: '0x5208' },
                { status: '0x1', gasUsed: '0x7a120' },
              ],
            },
          ],
        }),
        { status: 200 },
      ),
    );

    const okRes = await simulateRescueBundle({ snapshot, rpcUrl: 'https://rpc.test' });
    expect(okRes.ok).toBe(true);
    expect(okRes.steps).toHaveLength(2);
    expect(okRes.steps[1].gasUsed).toBe(500_000n);

    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: [
            {
              calls: [
                { status: '0x1', gasUsed: '0x5208' },
                { status: '0x0', gasUsed: '0x7a120', error: { message: 'out of gas' } },
              ],
            },
          ],
        }),
        { status: 200 },
      ),
    );

    const failRes = await simulateRescueBundle({ snapshot, rpcUrl: 'https://rpc.test' });
    expect(failRes.ok).toBe(false);
    expect(failRes.error).toContain('out of gas');

    fetchSpy.mockRestore();
  });
});
