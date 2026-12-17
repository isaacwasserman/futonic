import { expect, test } from "bun:test";
import { getTableColumns, getTableName } from "drizzle-orm";
import { getTableConfig as getMysqlTableConfig } from "drizzle-orm/mysql-core";
import { getTableConfig as getPgTableConfig } from "drizzle-orm/pg-core";
import { getTableConfig as getSqliteTableConfig } from "drizzle-orm/sqlite-core";
import {
	generateDrizzleSchema,
	generateStorageDrizzleSchema,
} from "./drizzle.js";
import { drizzleFor } from "./test-helpers.js";

const schema = {
	tables: {
		tickets: {
			name: "tickets",
			columns: {
				id: { type: "string", primaryKey: true },
				title: { type: "string" },
				details: { type: "string", optional: true },
				estimateHours: { type: "float", optional: true },
				status: { type: "enum", enumValues: ["open", "closed"] },
			},
			indexes: [
				{ columns: ["status"] },
				{ columns: ["title", "estimateHours"], unique: true },
				{ columns: ["details"], name: "ticket_details" },
			],
		},
		ticketEvents: {
			name: "ticket_events",
			columns: {
				id: { type: "string", primaryKey: true },
				ticketId: {
					type: "string",
					references: { table: "tickets", column: "id", onDelete: "cascade" },
				},
			},
		},
	},
} as const;

test("record keys are prefixed and capitalized", () => {
	const tables = generateDrizzleSchema({
		serviceSchema: schema,
		dialect: "sqlite",
		prefix: "ticketing",
		drizzle: drizzleFor("sqlite"),
	});

	expect(Object.keys(tables).sort()).toEqual([
		"ticketingTicketEvents",
		"ticketingTickets",
	]);
});

test("SQL table names are prefixed with the service id", () => {
	const tables = generateDrizzleSchema({
		serviceSchema: schema,
		dialect: "sqlite",
		prefix: "ticketing",
		drizzle: drizzleFor("sqlite"),
	});

	expect(getTableName(tables.ticketingTickets)).toBe("ticketing_tickets");
	expect(getTableName(tables.ticketingTicketEvents)).toBe(
		"ticketing_ticket_events",
	);
});

test("generated tables expose their columns", () => {
	const tables = generateDrizzleSchema({
		serviceSchema: schema,
		dialect: "pg",
		prefix: "svc",
		drizzle: drizzleFor("pg"),
	});

	// Tables come back as the host's base table type (precise column types
	// can't survive cross-version decoupling), so assert the columns are present
	// at runtime rather than via typed property access.
	const columns = getTableColumns(tables.svcTickets);
	expect(Object.keys(columns).sort()).toEqual([
		"details",
		"estimateHours",
		"id",
		"status",
		"title",
	]);
});

test("generates for every dialect, including enums and references", () => {
	const pg = generateDrizzleSchema({
		serviceSchema: schema,
		dialect: "pg",
		prefix: "svc",
		drizzle: drizzleFor("pg"),
	});
	const mysql = generateDrizzleSchema({
		serviceSchema: schema,
		dialect: "mysql",
		prefix: "svc",
		drizzle: drizzleFor("mysql"),
	});
	const sqlite = generateDrizzleSchema({
		serviceSchema: schema,
		dialect: "sqlite",
		prefix: "sqlitesvc",
		drizzle: drizzleFor("sqlite"),
	});
	expect(getTableName(pg.svcTickets)).toBe("svc_tickets");
	expect(getTableName(mysql.svcTicketEvents)).toBe("svc_ticket_events");
	expect(getTableName(sqlite.sqlitesvcTickets)).toBe("sqlitesvc_tickets");
});

test("generateStorageDrizzleSchema builds a storage table per service", () => {
	const schema = generateStorageDrizzleSchema(
		"svc",
		"sqlite",
		drizzleFor("sqlite"),
	);
	expect(getTableName(schema.svcStorageObjects)).toBe("svc_storage_objects");
	expect(Object.keys(getTableColumns(schema.svcStorageObjects)).sort()).toEqual(
		["contentType", "createdAt", "data", "key", "size"],
	);
	expect(
		getTableName(
			generateStorageDrizzleSchema("other", "sqlite", drizzleFor("sqlite"))
				.otherStorageObjects,
		),
	).toBe("other_storage_objects");
});

test("float columns map to each dialect's double-precision type", () => {
	const pg = generateDrizzleSchema({
		serviceSchema: schema,
		dialect: "pg",
		prefix: "svc",
		drizzle: drizzleFor("pg"),
	});
	const mysql = generateDrizzleSchema({
		serviceSchema: schema,
		dialect: "mysql",
		prefix: "svc",
		drizzle: drizzleFor("mysql"),
	});
	const sqlite = generateDrizzleSchema({
		serviceSchema: schema,
		dialect: "sqlite",
		prefix: "svc",
		drizzle: drizzleFor("sqlite"),
	});
	expect(
		[pg, mysql, sqlite].map((tables) =>
			getTableColumns(tables.svcTickets).estimateHours?.getSQLType(),
		),
	).toEqual(["double precision", "double", "real"]);
});

test("declared indexes are generated for every dialect", () => {
	type IndexConfig = {
		config: { name?: string; unique?: boolean; columns: unknown[] };
	};
	const indexesOf = ({ indexes }: { indexes: IndexConfig[] }) =>
		indexes.map(({ config: { name, unique, columns } }) => ({
			name,
			unique,
			columns: columns.map((c) => (c as { name: string }).name),
		}));
	const generate = <D extends "pg" | "mysql" | "sqlite">(dialect: D) =>
		generateDrizzleSchema({
			serviceSchema: schema,
			dialect,
			prefix: "svc",
			drizzle: drizzleFor(dialect as "pg"),
		}).svcTickets as never;

	const expected = [
		{ name: "svc_tickets_status_idx", unique: false, columns: ["status"] },
		{
			name: "svc_tickets_title_estimate_hours_unique",
			unique: true,
			columns: ["title", "estimate_hours"],
		},
		{ name: "svc_ticket_details", unique: false, columns: ["details"] },
	];
	expect(indexesOf(getPgTableConfig(generate("pg")))).toEqual(expected);
	expect(indexesOf(getMysqlTableConfig(generate("mysql")))).toEqual(expected);
	expect(indexesOf(getSqliteTableConfig(generate("sqlite")))).toEqual(expected);
});

test("an index on an unknown column throws", () => {
	expect(() =>
		generateDrizzleSchema({
			serviceSchema: {
				tables: {
					tickets: {
						name: "tickets",
						columns: { id: { type: "string", primaryKey: true } },
						indexes: [{ columns: ["missing"] }],
					},
				},
			},
			dialect: "sqlite",
			prefix: "svc",
			drizzle: drizzleFor("sqlite"),
		}),
	).toThrow('Index on table "svc_tickets" references unknown column "missing"');
});

test("MySQL keys string and enum columns as varchar, others as text", () => {
	const mysql = generateDrizzleSchema({
		serviceSchema: schema,
		dialect: "mysql",
		prefix: "svc",
		drizzle: drizzleFor("mysql"),
	});
	const sqlTypes = (table: Parameters<typeof getTableColumns>[0]) =>
		Object.fromEntries(
			Object.entries(getTableColumns(table)).map(([key, column]) => [
				key,
				column.getSQLType(),
			]),
		);
	expect(sqlTypes(mysql.svcTickets)).toMatchObject({
		id: "varchar(255)",
		title: "varchar(255)",
		details: "varchar(255)",
		status: "varchar(255)",
	});
	expect(sqlTypes(mysql.svcTicketEvents)).toMatchObject({
		ticketId: "varchar(255)",
	});

	const unindexed = generateDrizzleSchema({
		serviceSchema: {
			tables: {
				notes: {
					name: "notes",
					columns: {
						body: { type: "string" },
						kind: { type: "enum", enumValues: ["a", "b"] },
					},
				},
			},
		},
		dialect: "mysql",
		prefix: "svc",
		drizzle: drizzleFor("mysql"),
	});
	expect(sqlTypes(unindexed.svcNotes)).toEqual({
		body: "text",
		kind: "text",
	});
});
