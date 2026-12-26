import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import solc from "solc";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const contractsDir = path.resolve(__dirname, "..");
const artifactsDir = path.join(contractsDir, "artifacts");

const CONTRACT_FILES = [
  { file: "ConfidentialIntentGuard.sol", name: "ConfidentialIntentGuard" },
  { file: "MockIntentSettlementRouter.sol", name: "MockIntentSettlementRouter" },
];

export function compileAllContracts({ writeArtifact = true } = {}) {
  const sources = {};
  for (const entry of CONTRACT_FILES) {
    sources[entry.file] = {
      content: fs.readFileSync(path.join(contractsDir, entry.file), "utf8"),
    };
  }

  const input = {
    language: "Solidity",
    sources,
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: "shanghai",
      outputSelection: {
        "*": {
          "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object", "metadata"],
        },
      },
    },
  };

  const rawOutput = solc.compile(JSON.stringify(input));
  const output = JSON.parse(rawOutput);
  const diagnostics = output.errors || [];
  const errors = diagnostics.filter((d) => d.severity === "error");
  const warnings = diagnostics.filter((d) => d.severity === "warning");

  if (errors.length > 0 || warnings.length > 0) {
    const formatted = diagnostics.map((d) => `[${d.severity}] ${d.formattedMessage}`).join("\n");
    throw new Error(`Solidity compilation failed (${errors.length} errors, ${warnings.length} warnings):\n${formatted}`);
  }

  const artifacts = {};
  if (writeArtifact) {
    fs.mkdirSync(artifactsDir, { recursive: true });
  }

  for (const { file, name } of CONTRACT_FILES) {
    const contract = output.contracts?.[file]?.[name];
    if (!contract?.evm?.bytecode?.object) {
      throw new Error(`Compiled artifact missing ${name} bytecode.`);
    }
    const artifact = {
      contractName: name,
      compiler: `solc ${solc.version()}`,
      evmVersion: "shanghai",
      optimizer: { enabled: true, runs: 200 },
      abi: contract.abi,
      bytecode: `0x${contract.evm.bytecode.object}`,
      deployedBytecode: `0x${contract.evm.deployedBytecode.object}`,
      bytecodeBytes: contract.evm.bytecode.object.length / 2,
      compiledAt: new Date().toISOString(),
    };
    if (writeArtifact) {
      fs.writeFileSync(
        path.join(artifactsDir, `${name}.json`),
        JSON.stringify(artifact, null, 2) + "\n",
        "utf8"
      );
    }
    artifacts[name] = artifact;
  }

  return artifacts;
}

export function compileConfidentialIntentGuard(opts) {
  return compileAllContracts(opts).ConfidentialIntentGuard;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const artifacts = compileAllContracts({ writeArtifact: true });
  for (const [name, art] of Object.entries(artifacts)) {
    console.log(
      `Compiled ${name} (${art.compiler}, evm=${art.evmVersion}): ` +
        `0 errors, 0 warnings, ${art.bytecodeBytes} bytes initcode -> ${path.join(artifactsDir, `${name}.json`)}`
    );
  }
}
