export type ColumnDefinition = {
	name?: string;
	type:
		| "string"
		| "integer"
		| "float"
		| "boolean"
		| "timestamp"
		| "json"
		| "blob"
		| "enum";
	enumValues?: readonly unknown[];
	optional?: boolean;
	primaryKey?: boolean;
	defaultValue?: unknown;
	references?: {
		table: string;
		column: string;
		onDelete?: "cascade" | "restrict" | "set-null";
	};
};

export type IndexDefinition = {
	/** Column keys from the table's `columns`, in index order. */
	columns: readonly [string, ...string[]];
	unique?: boolean;
	/** Overrides the generated name. The SQL name is `${serviceId}_${name}`. */
	name?: string;
};

export type TableDefinition = {
	name: string;
	columns: Record<string, ColumnDefinition>;
	indexes?: readonly IndexDefinition[];
};

export type ServiceDBSchema = {
	tables: Record<string, TableDefinition>;
};
