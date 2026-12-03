---
'@push-notification/server': patch
'@push-notification/client': patch
---

delegated-identity ^0.3.2: each identity-chain JSON-RPC exchange times out after 10 seconds and answers 503, instead of holding the request while an RPC hangs. Docs: on a domain with an identity chain any account can get a 503 (the server first reads whether the address has code), and a spam request costs an `eth_blockNumber` plus an `eth_call`.
