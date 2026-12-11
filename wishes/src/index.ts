/** Public contract: https://wishes.inc/api-docs (reviewed 2026-10-15).
 * Server-side transaction reconciliation. Does not accept raw card data, move
 * money, credit a wallet, or interpret virtual-card issuance as a seller payout.
 */
export const WISHES_GATEWAY_ENDPOINT = 'https://qpgwfbyktffnnqizqzsk.supabase.co/functions/v1/gateway';
export const wishesPublicCapabilities = Object.freeze({
  transactionQuery: true,
  documentedCardPayments: true,
  documentedRefunds: true,
  sellerBankPayouts: false,
  verifiedWebhookContract: false,
  hostedCheckoutContract: false,
});
export type WishesTransaction = {
  transactionId: string;
  orderId: string;
  type: string;
  status: string;
  amountCents: number;
  currency: string;
};

const identifier = (value: string) => {
  if (typeof value !== 'string' || !value.trim() || value.length > 200) throw new Error('Wishes: valid transaction ID required');
  return value;
};
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Wishes: malformed response');
  return value as Record<string, unknown>;
};
const string = (value: unknown) => {
  if (typeof value !== 'string' || !value.length) throw new Error('Wishes: incomplete transaction');
  return value;
};
export const wishesAmountToCents = (value: unknown): number => {
  if (typeof value !== 'number' && typeof value !== 'string') throw new Error('Wishes: invalid amount');
  const raw=String(value);
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) throw new Error('Wishes: amount must have at most two decimal places');
  const [whole, fraction='']=raw.split('.');
  const exact=BigInt(whole!) * 100n + BigInt(fraction.padEnd(2,'0'));
  if (exact > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Wishes: amount exceeds exact integer range');
  return Number(exact);
};

export const createWishesTransactionReader = ({securityKey,fetch:request=globalThis.fetch,timeoutMs=10000}: {
  securityKey:string;fetch?:typeof fetch;timeoutMs?:number;
}) => {
  if (!/^sk_\S+$/.test(securityKey)) throw new Error('Wishes: a server-side private key is required');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs<1 || timeoutMs>60000) throw new Error('Wishes: invalid timeout');
  return {
    async transaction(transactionId: string): Promise<WishesTransaction | null> {
      identifier(transactionId);
      let response: Response;
      try {
        response=await request(WISHES_GATEWAY_ENDPOINT,{
          method:'POST',redirect:'error',
          headers:{'Content-Type':'application/json',Authorization:`Bearer ${securityKey}`},
          body:JSON.stringify({type:'query',transactionid:transactionId,result_limit:'2'}),
          signal:AbortSignal.timeout(timeoutMs),
        });
      } catch { throw new Error('Wishes: transaction lookup unavailable; no wallet action was taken'); }
      if (!response.ok) throw new Error(`Wishes: transaction lookup HTTP ${response.status}`);
      let data:Record<string,unknown>;
      try { data=object(await response.json()); } catch { throw new Error('Wishes: malformed response'); }
      if(data.response!=='1') throw new Error('Wishes: transaction lookup was not approved');
      if(!Array.isArray(data.transactions)) throw new Error('Wishes: missing transactions');
      if(data.transactions.length===0) return null;
      if(data.transactions.length!==1) throw new Error('Wishes: ambiguous transaction lookup');
      const tx=object(data.transactions[0]);
      if(tx.transactionid!==transactionId) throw new Error('Wishes: transaction ID mismatch');
      return {transactionId,orderId:string(tx.order_id),type:string(tx.type),status:string(tx.status),amountCents:wishesAmountToCents(tx.amount),currency:string(tx.currency)};
    },
  };
};

/** Reconciliation only. Callers must persist a verified local order binding and
 * independently establish delivery, refund/dispute handling and payout eligibility.
 */
export const assertWishesSettledPurchase = (transaction:WishesTransaction, expected:{transactionId:string;orderId:string;amountCents:number;currency:string}) => {
  if(!Number.isSafeInteger(expected.amountCents) || expected.amountCents<=0) throw new Error('Wishes: invalid expected amount');
  if(transaction.transactionId!==expected.transactionId || transaction.orderId!==expected.orderId || transaction.amountCents!==expected.amountCents || transaction.currency!==expected.currency) throw new Error('Wishes: purchase does not match the local order');
  if(transaction.status!=='settled' || !['sale','capture'].includes(transaction.type)) throw new Error('Wishes: purchase is not settled');
  return transaction;
};
