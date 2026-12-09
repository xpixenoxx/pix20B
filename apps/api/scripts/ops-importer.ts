import {
  AdminIbjaRateLockRequestSchema,
  AdminIbjaRateLockResponseSchema,
  AdminProductMutationResponseSchema,
  CreateAdminProductRequestSchema,
  InventoryBalanceDtoSchema,
  StaffAuthSessionResponseSchema,
  type AdminIbjaRateLockResponse,
  type CreateAdminProductRequest
} from "@silver/api-contracts";

export type OpsFetchFn = (
  input: string,
  init?: RequestInit
) => Promise<Response>;

export interface ParsedCsvCatalogueRow {
  readonly rowNumber: number;
  readonly product: CreateAdminProductRequest;
  readonly initialStock: {
    readonly storeId: string;
    readonly availableQty: number;
  } | null;
}

export interface CsvImportSummary {
  readonly dryRun: boolean;
  readonly totalRows: number;
  readonly createdProducts: number;
  readonly updatedBalances: number;
  readonly slugs: readonly string[];
}

const DEFAULT_BLUR_DATA_URL =
  "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=";

export function tokenizeCsv(csvText: string): string[][] {
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i++) {
    const ch = csvText[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (csvText[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      currentRow.push(field.trim());
      field = "";
    } else if (ch === "\r") {
      continue;
    } else if (ch === "\n") {
      currentRow.push(field.trim());
      field = "";
      if (currentRow.some((cell) => cell.length > 0)) {
        rows.push(currentRow);
      }
      currentRow = [];
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || currentRow.length > 0) {
    currentRow.push(field.trim());
    if (currentRow.some((cell) => cell.length > 0)) {
      rows.push(currentRow);
    }
  }

  return rows;
}

function parseIntField(
  raw: string | undefined,
  fieldName: string,
  rowNo: number
): number {
  const val = Number.parseInt(raw ?? "", 10);
  if (!Number.isSafeInteger(val)) {
    throw new Error(
      `CSV row #${String(rowNo)}: '${fieldName}' must be an integer (got '${String(raw)}')`
    );
  }
  return val;
}

export function parseCatalogueCsv(csvText: string): ParsedCsvCatalogueRow[] {
  const matrix = tokenizeCsv(csvText);
  if (matrix.length < 2) {
    throw new Error("CSV must contain a header row and at least one product row");
  }

  const headers = matrix[0]!;
  const parsedRows: ParsedCsvCatalogueRow[] = [];

  for (let idx = 1; idx < matrix.length; idx++) {
    const rowNo = idx + 1;
    const cells = matrix[idx]!;
    const record: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      const key = headers[c];
      if (key) {
        record[key] = cells[c] ?? "";
      }
    }

    const grossMg = parseIntField(record["grossMg"], "grossMg", rowNo);
    const lessMg = record["lessMg"]
      ? parseIntField(record["lessMg"], "lessMg", rowNo)
      : 0;
    const netMg = parseIntField(record["netMg"], "netMg", rowNo);
    const makingChargeValue = parseIntField(
      record["makingChargeValue"],
      "makingChargeValue",
      rowNo
    );
    const stoneChargePaise = record["stoneChargePaise"]
      ? parseIntField(record["stoneChargePaise"], "stoneChargePaise", rowNo)
      : 0;

    const r2Key400w = record["r2Key400w"] ?? "";
    const r2Key800w = record["r2Key800w"] ?? "";
    const r2Key1800w = record["r2Key1800w"] ?? "";
    const hasMedia =
      r2Key400w.length > 0 && r2Key800w.length > 0 && r2Key1800w.length > 0;

    const candidate = {
      slug: record["slug"] ?? "",
      title: record["title"] ?? "",
      subtitle: record["subtitle"] ? record["subtitle"] : null,
      description: record["description"] ?? "",
      categoryId: record["categoryId"] ?? "",
      primaryCollectionId: record["collectionId"]
        ? record["collectionId"]
        : null,
      hsnCode: record["hsnCode"] || "711311",
      purity: record["purity"] ?? "",
      inventoryMode: record["inventoryMode"] || "SKU_QUANTITY",
      makingChargeMode: record["makingChargeMode"] ?? "",
      makingChargeValue,
      stoneChargePaise,
      referenceWeight: { grossMg, lessMg, netMg },
      attributes: {},
      status: "ACTIVE",
      variants: [
        {
          skuCode: record["skuCode"] ?? "",
          title: record["variantTitle"] || "Standard",
          sizeLabel: record["sizeLabel"] ? record["sizeLabel"] : null,
          weight: { grossMg, lessMg, netMg },
          makingChargeOverridePaise: null,
          stoneChargePaise,
          sortOrder: 1
        }
      ],
      media: hasMedia
        ? [
            {
              variantId: null,
              r2Key400w,
              r2Key800w,
              r2Key1800w,
              mimeType: "image/webp",
              altText:
                record["altText"] || record["title"] || "Silver jewellery",
              blurDataUrl: record["blurDataUrl"] || DEFAULT_BLUR_DATA_URL,
              widthPx: 1800,
              heightPx: 1800,
              sortOrder: 1
            }
          ]
        : []
    };

    const validated = CreateAdminProductRequestSchema.safeParse(candidate);
    if (!validated.success) {
      const issueSummary = validated.error.issues
        .map((iss) => `${iss.path.join(".")}: ${iss.message}`)
        .join("; ");
      throw new Error(
        `CSV row #${String(rowNo)} failed contract validation: ${issueSummary}`
      );
    }

    const storeId = record["storeId"] ?? "";
    const initialQtyStr = record["initialQty"] ?? "";
    const initialStock =
      storeId.length > 0 &&
      initialQtyStr.length > 0 &&
      validated.data.inventoryMode === "SKU_QUANTITY"
        ? {
            storeId,
            availableQty: parseIntField(initialQtyStr, "initialQty", rowNo)
          }
        : null;

    parsedRows.push({
      rowNumber: rowNo,
      product: validated.data,
      initialStock
    });
  }

  return parsedRows;
}

export async function authenticateOpsStaff(args: {
  readonly baseUrl: string;
  readonly email: string;
  readonly password: string;
  readonly fetchFn?: OpsFetchFn;
}): Promise<string> {
  const fetchImpl = args.fetchFn ?? fetch;
  const res = await fetchImpl(`${args.baseUrl}/v1/auth/staff/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: args.email, password: args.password })
  });
  if (!res.ok) {
    throw new Error(
      `Ops CLI staff login failed with HTTP ${String(res.status)}`
    );
  }
  const session = StaffAuthSessionResponseSchema.parse(await res.json());
  return session.accessToken;
}

export async function runCatalogueCsvImport(args: {
  readonly csvText: string;
  readonly baseUrl: string;
  readonly accessToken?: string;
  readonly dryRun: boolean;
  readonly fetchFn?: OpsFetchFn;
}): Promise<CsvImportSummary> {
  const rows = parseCatalogueCsv(args.csvText);
  if (args.dryRun) {
    return {
      dryRun: true,
      totalRows: rows.length,
      createdProducts: 0,
      updatedBalances: 0,
      slugs: rows.map((r) => r.product.slug)
    };
  }

  if (!args.accessToken) {
    throw new Error("accessToken is required when dryRun is false");
  }

  const fetchImpl = args.fetchFn ?? fetch;
  const authHeaders = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${args.accessToken}`,
    "X-Surface": "admin"
  };

  let createdProducts = 0;
  let updatedBalances = 0;

  for (const row of rows) {
    const createRes = await fetchImpl(
      `${args.baseUrl}/v1/admin/catalogue/products`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify(row.product)
      }
    );
    if (!createRes.ok) {
      const errBody = await createRes.text();
      throw new Error(
        `Row #${String(row.rowNumber)} (${row.product.slug}) product creation failed (${String(createRes.status)}): ${errBody}`
      );
    }
    const created = AdminProductMutationResponseSchema.parse(
      await createRes.json()
    );
    createdProducts++;

    const firstVariant = created.product.variants[0];
    if (row.initialStock && firstVariant && row.initialStock.availableQty > 0) {
      const balRes = await fetchImpl(
        `${args.baseUrl}/v1/admin/inventory/balances`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            variantId: firstVariant.id,
            storeId: row.initialStock.storeId,
            availableQty: row.initialStock.availableQty
          })
        }
      );
      if (!balRes.ok) {
        const errBody = await balRes.text();
        throw new Error(
          `Row #${String(row.rowNumber)} (${row.product.slug}) stock balance update failed (${String(balRes.status)}): ${errBody}`
        );
      }
      InventoryBalanceDtoSchema.parse(await balRes.json());
      updatedBalances++;
    }
  }

  return {
    dryRun: false,
    totalRows: rows.length,
    createdProducts,
    updatedBalances,
    slugs: rows.map((r) => r.product.slug)
  };
}

export async function runIbjaRateLock(args: {
  readonly baseUrl: string;
  readonly accessToken: string;
  readonly silver999PaisePerGram: number;
  readonly ttlMinutes?: number;
  readonly fetchFn?: OpsFetchFn;
}): Promise<AdminIbjaRateLockResponse> {
  const payload = AdminIbjaRateLockRequestSchema.parse({
    silver999PaisePerGram: args.silver999PaisePerGram,
    ttlMinutes: args.ttlMinutes ?? 240
  });
  const fetchImpl = args.fetchFn ?? fetch;
  const res = await fetchImpl(
    `${args.baseUrl}/v1/admin/pricing/rates/ibja-lock`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${args.accessToken}`,
        "X-Surface": "admin"
      },
      body: JSON.stringify(payload)
    }
  );
  if (!res.ok) {
    throw new Error(`IBJA rate lock failed with HTTP ${String(res.status)}`);
  }
  return AdminIbjaRateLockResponseSchema.parse(await res.json());
}
