export class BscClient {
  constructor({
    rpcUrl = "https://data-seed-prebsc-1-s1.bnbchain.org:8545",
    transport,
  } = {}) {
    if (!transport) {
      throw new Error("BscClient requires a MixnetTransport instance.");
    }
    this.rpcUrl = rpcUrl;
    this.transport = transport;
    this._rpcId = 1;
  }

  async rpcCall(flowName, method, params = []) {
    const id = this._rpcId++;
    const res = await this.transport.guardedFetch(flowName, this.rpcUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params,
      }),
    });

    if (!res.ok) {
      throw new Error(`BSC RPC ${method} failed: HTTP ${res.status}`);
    }
    const payload = await res.json();
    if (payload.error) {
      throw new Error(`BSC RPC ${method} error ${payload.error.code}: ${payload.error.message}`);
    }
    return payload.result;
  }

  async getBlockNumber() {
    const hex = await this.rpcCall("bsc_rpc_block_number", "eth_blockNumber", []);
    return Number(BigInt(hex));
  }

  async getChainId() {
    const hex = await this.rpcCall("bsc_rpc_chain_id", "eth_chainId", []);
    return Number(BigInt(hex));
  }

  async getBalance(address) {
    const hex = await this.rpcCall("bsc_rpc_get_balance", "eth_getBalance", [address, "latest"]);
    return BigInt(hex);
  }

  async call(txObject, blockTag = "latest") {
    return this.rpcCall("bsc_rpc_eth_call", "eth_call", [txObject, blockTag]);
  }
}
