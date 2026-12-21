// Known EVM chains for anchoring: names, testnet flag and block explorers (for links to anchor
// transactions). Any other chain id still works; it just shows without a name or explorer link.
// Cheapest place to anchor today: an L2 such as Base, Optimism or Arbitrum (one small transaction per
// seal period). Ethereum mainnet works too, at a much higher gas cost.
// rpc: a public RPC a wallet can add the chain with (OKX Wallet "add network"); rpcHint: advice for the server.
export type ChainInfo = { id: number; name: string; symbol: string; testnet: boolean; explorer: string | null; rpc?: string; rpcHint?: string };

const CHAINS: ChainInfo[] = [
  { id: 1, name: "Ethereum", symbol: "ETH", testnet: false, explorer: "https://etherscan.io" },
  { id: 8453, name: "Base", symbol: "ETH", testnet: false, explorer: "https://basescan.org", rpc: "https://mainnet.base.org", rpcHint: "https://mainnet.base.org (public, rate limited) or a provider URL" },
  { id: 10, name: "OP Mainnet", symbol: "ETH", testnet: false, explorer: "https://optimistic.etherscan.io" },
  { id: 42161, name: "Arbitrum One", symbol: "ETH", testnet: false, explorer: "https://arbiscan.io" },
  { id: 4663, name: "Robinhood Chain", symbol: "ETH", testnet: false, explorer: "https://robinhoodchain.blockscout.com", rpc: "https://rpc.mainnet.chain.robinhood.com", rpcHint: "https://rpc.mainnet.chain.robinhood.com (public, rate limited) or a provider URL" },
  { id: 137, name: "Polygon PoS", symbol: "POL", testnet: false, explorer: "https://polygonscan.com" },
  { id: 11155111, name: "Sepolia", symbol: "ETH", testnet: true, explorer: "https://sepolia.etherscan.io" },
  { id: 84532, name: "Base Sepolia", symbol: "ETH", testnet: true, explorer: "https://sepolia.basescan.org", rpc: "https://sepolia.base.org", rpcHint: "https://sepolia.base.org" },
  { id: 11155420, name: "OP Sepolia", symbol: "ETH", testnet: true, explorer: "https://sepolia-optimism.etherscan.io" },
  { id: 421614, name: "Arbitrum Sepolia", symbol: "ETH", testnet: true, explorer: "https://sepolia.arbiscan.io" },
  { id: 46630, name: "Robinhood Chain Testnet", symbol: "ETH", testnet: true, explorer: "https://explorer.testnet.chain.robinhood.com", rpc: "https://rpc.testnet.chain.robinhood.com", rpcHint: "https://rpc.testnet.chain.robinhood.com" },
  { id: 31337, name: "Local Hardhat", symbol: "ETH", testnet: true, explorer: null },
];

export function chainInfo(id: number): ChainInfo {
  return CHAINS.find((c) => c.id === id) || { id, name: `chain ${id}`, symbol: "ETH", testnet: false, explorer: null };
}

export const knownChains = () => CHAINS.filter((c) => c.id !== 31337);

export const txUrl = (chainId: number, tx: string) => {
  const e = chainInfo(chainId).explorer;
  return e && /^0x[0-9a-fA-F]{64}$/.test(tx) ? `${e}/tx/${tx}` : null;
};
export const addressUrl = (chainId: number, address: string) => {
  const e = chainInfo(chainId).explorer;
  return e && /^0x[0-9a-fA-F]{40}$/.test(address) ? `${e}/address/${address}` : null;
};
