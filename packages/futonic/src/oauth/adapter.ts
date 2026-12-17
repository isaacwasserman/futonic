/** Stores `oidc-provider` models in the service's `oauth_records` table. */

import { createHash } from "node:crypto";
import type { Kysely } from "kysely";
import type { Adapter, AdapterPayload } from "oidc-provider";
import type { OAuthDB, OAuthRecordRow } from "./tables.js";

/** Models whose id is a bearer secret: the table keeps only its hash. */
const SECRET_MODELS = new Set([
	"AccessToken",
	"AuthorizationCode",
	"RefreshToken",
	"ClientCredentials",
	"DeviceCode",
	"BackchannelAuthenticationRequest",
	"RegistrationAccessToken",
	"InitialAccessToken",
	"PreAuthorizedCode",
]);

const now = () => Math.floor(Date.now() / 1000);

export function createAdapterFactory(db: Kysely<OAuthDB>) {
	return (model: string): Adapter => {
		const secret = SECRET_MODELS.has(model);
		const keyOf = (id: string) =>
			`${model}:${secret ? createHash("sha256").update(id).digest("hex") : id}`;

		const load = (row: OAuthRecordRow | undefined, id?: string) => {
			if (!row) return undefined;
			if (row.expiresAt !== null && row.expiresAt <= now()) return undefined;
			const payload = JSON.parse(row.payload) as AdapterPayload;
			if (payload.jti === "" && id) payload.jti = id;
			if (row.consumedAt !== null) payload.consumed = row.consumedAt;
			return payload;
		};

		const findBy = async (column: "uid" | "userCode", value: string) =>
			load(
				await db
					.selectFrom("oauthRecords")
					.selectAll()
					.where("model", "=", model)
					.where(column, "=", value)
					.executeTakeFirst(),
			);

		return {
			async upsert(id, payload, expiresIn) {
				const key = keyOf(id);
				const stored =
					secret && payload.jti ? { ...payload, jti: "" } : payload;
				const row: OAuthRecordRow = {
					key,
					model,
					payload: JSON.stringify(stored),
					grantId: payload.grantId ?? null,
					uid: payload.uid ?? null,
					userCode: payload.userCode ?? null,
					expiresAt: expiresIn ? now() + expiresIn : null,
					consumedAt: null,
				};
				await db.transaction().execute(async (trx) => {
					await trx
						.deleteFrom("oauthRecords")
						.where((eb) =>
							eb.or([eb("key", "=", key), eb("expiresAt", "<=", now())]),
						)
						.execute();
					await trx.insertInto("oauthRecords").values(row).execute();
				});
			},
			async find(id) {
				return load(
					await db
						.selectFrom("oauthRecords")
						.selectAll()
						.where("key", "=", keyOf(id))
						.executeTakeFirst(),
					id,
				);
			},
			findByUid: (uid) => findBy("uid", uid),
			findByUserCode: (userCode) => findBy("userCode", userCode),
			async consume(id) {
				await db
					.updateTable("oauthRecords")
					.set({ consumedAt: now() })
					.where("key", "=", keyOf(id))
					.execute();
			},
			async destroy(id) {
				await db
					.deleteFrom("oauthRecords")
					.where("key", "=", keyOf(id))
					.execute();
			},
			async revokeByGrantId(grantId) {
				await db
					.deleteFrom("oauthRecords")
					.where("model", "=", model)
					.where("grantId", "=", grantId)
					.execute();
			},
		};
	};
}
