import { $ } from "bun";

console.log("[futonic] Building...");

await $`rm -rf dist`;
await Bun.build({
	entrypoints: [
		"src/index.ts",
		"src/client.ts",
		"src/drizzle.ts",
		"src/adapters/index.ts",
		"src/adapters/oidc.ts",
		"src/oauth/index.ts",
	],
	outdir: "dist",
	target: "node",
	format: "esm",
	splitting: true,
	external: [
		"files-sdk",
		"better-call",
		"better-call/client",
		"kysely",
		"drizzle-orm",
		"drizzle-orm/pg-core",
		"drizzle-orm/mysql-core",
		"drizzle-orm/sqlite-core",
		"pg",
		"mysql2",
		"better-sqlite3",
		"oauth4webapi",
		"oidc-provider",
		"fetch-to-node",
	],
});

await $`bunx tsc -p tsconfig.build.json --emitDeclarationOnly`;

console.log("[futonic] Build complete.");
