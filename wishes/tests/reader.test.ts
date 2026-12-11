import {expect,test} from 'bun:test';
import {createWishesTransactionReader,assertWishesSettledPurchase,wishesAmountToCents,wishesPublicCapabilities} from '../src';
const tx={transactionid:'tx-1',order_id:'order-1',type:'sale',status:'settled',amount:5000,currency:'USD'};
const mock=(data:unknown,status=200)=>(async()=>new Response(JSON.stringify(data),{status})) as typeof fetch;
test('query uses the documented endpoint, private bearer key and exact ID',async()=>{
  let sent:any;
  const reader=createWishesTransactionReader({securityKey:'sk_test_only',fetch:(async(url,init)=>{sent={url,init};return new Response(JSON.stringify({response:'1',transactions:[tx]}))}) as typeof fetch});
  const result=await reader.transaction('tx-1');
  expect(JSON.parse(sent.init.body)).toEqual({type:'query',transactionid:'tx-1',result_limit:'2'});
  expect(sent.init.headers.Authorization).toBe('Bearer sk_test_only');
  expect(sent.init.redirect).toBe('error');
  expect(result?.amountCents).toBe(500000);
  expect(assertWishesSettledPurchase(result!,{transactionId:'tx-1',orderId:'order-1',amountCents:500000,currency:'USD'})).toBe(result!);
});
test('missing, ambiguous, declined and malformed results fail closed',async()=>{
  for(const data of [{response:'2',transactions:[tx]},{response:'1',transactions:[tx,tx]},{response:'1',transactions:[{...tx,transactionid:'wrong'}]},{response:'1',transactions:[{...tx,amount:1.234}]},{response:'1'}]){
    await expect(createWishesTransactionReader({securityKey:'sk_test',fetch:mock(data)}).transaction('tx-1')).rejects.toThrow();
  }
  expect(await createWishesTransactionReader({securityKey:'sk_test',fetch:mock({response:'1',transactions:[]})}).transaction('tx-1')).toBeNull();
});
test('network errors do not retry or disclose credentials or provider payloads',async()=>{
  let calls=0;
  const reader=createWishesTransactionReader({securityKey:'sk_private',fetch:(async()=>{calls++;throw new Error('sk_private')}) as typeof fetch});
  await expect(reader.transaction('tx-1')).rejects.toThrow('lookup unavailable');expect(calls).toBe(1);
});
test('a successful authorization, wrong order or currency is not a settled purchase',()=>{
  const parsed={transactionId:'tx-1',orderId:'order-1',type:'sale',status:'settled',amountCents:500000,currency:'USD'};
  const expected={transactionId:'tx-1',orderId:'order-1',amountCents:500000,currency:'USD'};
  for(const change of [{type:'auth'},{status:'pending'},{currency:'EUR'},{orderId:'other'},{amountCents:499999}]) expect(()=>assertWishesSettledPurchase({...parsed,...change},expected)).toThrow();
});
test('amount conversion preserves cents and rejects unsupported precision',()=>{
  expect(wishesAmountToCents(49.99)).toBe(4999);expect(wishesAmountToCents('50000.01')).toBe(5000001);
  for(const value of [-1,NaN,Infinity,'1.001','1e5','900719925474099.99'])expect(()=>wishesAmountToCents(value)).toThrow();
  expect(wishesPublicCapabilities.sellerBankPayouts).toBe(false);
});
