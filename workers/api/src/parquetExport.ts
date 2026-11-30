import { Table as ArrowTable, tableFromJSON, tableToIPC } from "apache-arrow";
import { writeParquet, Table as WasmTable, WriterPropertiesBuilder, Compression } from "parquet-wasm/bundler";

export { normalizeExportRow } from "./exportUtils";

export function buildLabelsParquetBytes(
  rows: Record<string, unknown>[],
  compression: "snappy" | "zstd" = "snappy"
): Uint8Array {
  const arrowTable = rows.length === 0 ? new ArrowTable() : tableFromJSON(rows as any);
  const ipc = tableToIPC(arrowTable, "stream");
  const wasmTable = WasmTable.fromIPCStream(ipc);
  const codec = compression === "zstd" ? Compression.ZSTD : Compression.SNAPPY;
  const props = new WriterPropertiesBuilder().setCompression(codec).build();
  return writeParquet(wasmTable, props);
}

export function buildLabelsArrowIpcBytes(rows: Record<string, unknown>[]): Uint8Array {
  const arrowTable = rows.length === 0 ? new ArrowTable() : tableFromJSON(rows as any);
  return tableToIPC(arrowTable, "stream");
}
