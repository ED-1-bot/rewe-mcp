import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ReweApiError } from "../errors.js";
import {
  mapEbonSummary,
  mapOrderDetail,
  mapOrderSummary,
  mapProductSummary,
} from "../mappers.js";
import {
  EbonSummary,
  ReweOrderDetail,
  ReweOrderSummary,
  ReweProduct,
} from "../types.js";
import { getDefaultConfigDir } from "../token-store.js";
import { ReweTransport } from "./transport.js";

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export function getEbonPdfDir(): string {
  const override = process.env.REWE_EBON_PDF_DIR?.trim();
  return override
    ? path.resolve(override.replace(/^~/, os.homedir()))
    : path.join(getDefaultConfigDir(), "ebons");
}

/**
 * Accepts only a plain file name; REWE receipts may not be written outside the
 * eBon PDF directory or overwrite an existing file.
 */
export function resolveEbonSavePath(savePath: string): string {
  const name = savePath.trim();
  if (
    !name ||
    name === "." ||
    name === ".." ||
    /[\\/\0]/.test(name) ||
    path.isAbsolute(name) ||
    !/^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u.test(name) ||
    name.endsWith(".") ||
    WINDOWS_RESERVED_NAME.test(name)
  ) {
    throw new ReweApiError(
      "INVALID_INPUT",
      `savePath must be a plain file name inside the eBon PDF directory (no path separators or '..'): ${savePath}`
    );
  }
  const dir = getEbonPdfDir();
  const resolved = path.resolve(dir, name);
  if (path.dirname(resolved) !== dir) {
    throw new ReweApiError("INVALID_INPUT", `savePath escapes the eBon PDF directory: ${savePath}`);
  }
  return resolved;
}

export async function listEbons(
  t: ReweTransport,
  limit?: number
): Promise<{
  ebonActive?: boolean;
  totalCount: number;
  receipts: EbonSummary[];
}> {
  const [ebonsRes, statusRes] = await Promise.allSettled([
    t.request<any>("/api/ebons", {
      host: "mobile",
      authMode: "required",
    }),
    t.request<any>("/api/ebon-status", {
      host: "mobile",
      authMode: "required",
    }),
  ]);

  if (ebonsRes.status === "rejected") {
    throw ebonsRes.reason;
  }

  const raw = ebonsRes.value;
  const list: any[] =
    raw?.getEbons?.items ||
    raw?.eBons?.receiptList ||
    raw?.receiptList ||
    raw?.items ||
    (Array.isArray(raw) ? raw : []);

  const mapped = Array.isArray(list) ? list.map(mapEbonSummary) : [];
  const receipts = limit && limit > 0 ? mapped.slice(0, limit) : mapped;

  const statusData = statusRes.status === "fulfilled" ? statusRes.value : undefined;
  const ebonActive =
    statusData?.ebonStatus?.active ??
    statusData?.active ??
    undefined;

  return {
    ...(ebonActive !== undefined ? { ebonActive: Boolean(ebonActive) } : {}),
    totalCount: mapped.length,
    receipts,
  };
}

export async function getEbonPdf(
  t: ReweTransport,
  ebonId: string,
  savePath?: string
): Promise<{
  id: string;
  sizeBytes: number;
  savedTo?: string;
  base64Pdf?: string;
}> {
  const id = ebonId.trim();
  if (!id) {
    throw new ReweApiError("INVALID_INPUT", "ebonId must not be empty.");
  }

  const resolvedSavePath =
    savePath !== undefined ? resolveEbonSavePath(savePath) : undefined;

  const pdfBuf = await t.requestBinary(
    `/api/receipts/${encodeURIComponent(id)}/pdf`,
    {
      host: "mobile",
      authMode: "required",
      headers: {
        Accept: "application/pdf, application/octet-stream, */*",
      },
    }
  );

  if (resolvedSavePath) {
    const resolved = resolvedSavePath;
    fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
    try {
      fs.writeFileSync(resolved, pdfBuf, { flag: "wx", mode: 0o600 });
    } catch (err: any) {
      if (err?.code === "EEXIST") {
        throw new ReweApiError(
          "INVALID_INPUT",
          `Refusing to overwrite existing file: ${resolved}. Choose a different file name.`
        );
      }
      throw err;
    }
    return {
      id,
      sizeBytes: pdfBuf.byteLength,
      savedTo: resolved,
    };
  }

  return {
    id,
    sizeBytes: pdfBuf.byteLength,
    base64Pdf: pdfBuf.toString("base64"),
  };
}

export async function listOrders(
  t: ReweTransport,
  limit?: number
): Promise<ReweOrderSummary[]> {
  const data = await t.request<any>("/api/orders/history", {
    host: "mobile",
    authMode: "required",
  });

  const list: any[] =
    data?.orderHistory?.orders ||
    data?.orders ||
    (Array.isArray(data) ? data : []);
  const mapped = Array.isArray(list) ? list.map(mapOrderSummary) : [];
  return limit && limit > 0 ? mapped.slice(0, limit) : mapped;
}

export async function getOrderDetails(
  t: ReweTransport,
  orderId: string
): Promise<ReweOrderDetail> {
  const id = orderId.trim();
  if (!id) {
    throw new ReweApiError("INVALID_INPUT", "orderId must not be empty.");
  }
  const data = await t.request<any>(`/api/orders/${encodeURIComponent(id)}`, {
    host: "mobile",
    authMode: "required",
  });
  return mapOrderDetail(data);
}

export async function getPurchasedProducts(
  t: ReweTransport,
  options: {
    page?: number;
    objectsPerPage?: number;
    filter?: string;
  } = {}
): Promise<ReweProduct[]> {
  const cfg = t.getMarketConfig();
  const data = await t.request<any>("/api/purchased-products", {
    host: "mobile",
    authMode: "required",
    marketId: cfg.marketId,
    zipCode: cfg.zipCode,
    serviceType: cfg.serviceType,
    includeMarketHeaders: true,
    query: {
      page: options.page ?? 1,
      objectsPerPage: options.objectsPerPage ?? 50,
      ...(options.filter ? { filter: options.filter } : {}),
    },
  });

  const list: any[] =
    data?.purchasedProducts?.products ||
    data?.products ||
    (Array.isArray(data) ? data : []);
  return Array.isArray(list) ? list.map(mapProductSummary) : [];
}
