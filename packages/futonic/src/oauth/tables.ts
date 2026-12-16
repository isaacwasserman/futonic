export const OAUTH_TABLES = {
	oauthRecords: {
		name: "oauth_records",
		columns: {
			key: { type: "string", primaryKey: true },
			model: { type: "string" },
			payload: { type: "string" },
			grantId: { type: "string", optional: true },
			uid: { type: "string", optional: true },
			userCode: { type: "string", optional: true },
			expiresAt: { type: "integer", optional: true },
			consumedAt: { type: "integer", optional: true },
		},
		indexes: [
			{ columns: ["grantId"] },
			{ columns: ["uid"] },
			{ columns: ["expiresAt"] },
		],
	},
	oauthIdentities: {
		name: "oauth_identities",
		columns: {
			subject: { type: "string", primaryKey: true },
			identity: { type: "string" },
			state: { type: "string", optional: true },
			updatedAt: { type: "integer" },
		},
	},
} as const;

export type OAuthRecordRow = {
	key: string;
	model: string;
	payload: string;
	grantId: string | null;
	uid: string | null;
	userCode: string | null;
	expiresAt: number | null;
	consumedAt: number | null;
};

export type OAuthIdentityRow = {
	subject: string;
	identity: string;
	state: string | null;
	updatedAt: number;
};

export type OAuthDB = {
	oauthRecords: OAuthRecordRow;
	oauthIdentities: OAuthIdentityRow;
};
