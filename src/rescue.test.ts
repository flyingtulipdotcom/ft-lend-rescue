import { describe, expect, it, vi } from 'vitest';
import { decodeFunctionData, maxUint256, type Address } from 'viem';
import {
  APPROVE_GAS_LIMIT,
  buildRescueTransactions,
  computeFullDebt,
  computeGasFundingWei,
  computeRepayBuffer,
  computeSweepableEth,
  ERC20_ABI,
  ETH_TRANSFER_GAS_LIMIT,
  normalizePrivateKey,
  parsePrefillFromHash,
  POSITIONS_MANAGER_ABI,
  POSITIONS_MANAGER_ETH,
  REPAY_FOR_GAS_LIMIT,
  signRescueBundle,
  simulateRescueBundle,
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
