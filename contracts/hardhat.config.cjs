require("@nomicfoundation/hardhat-ethers");
require("@nomicfoundation/hardhat-chai-matchers");

/** Local chain for development: `npm run node` (chain id 31337). Robinhood Chain testnet: set RH_RPC_URL. */
module.exports = {
  solidity: { version: "0.8.24", settings: { optimizer: { enabled: true, runs: 200 } } },
  networks: process.env.RH_RPC_URL
    ? { robinhood: { url: process.env.RH_RPC_URL, accounts: process.env.DEPLOYER_KEY ? [process.env.DEPLOYER_KEY] : [] } }
    : {},
};
