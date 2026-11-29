import { useI18n } from "../lib/i18n";
import type { ImportIssue } from "../../../../workers/api/src/importer";

export function ImportIssues({ issues }: { issues: ImportIssue[] }) {
  const { t } = useI18n();
  if (!issues.length) return null;
  const errors = issues.filter((i) => i.severity === "error");
  const warnings = issues.filter((i) => i.severity === "warning");
  const render = (list: ImportIssue[], color: string, title: string) =>
    list.length === 0 ? null : (
      <div style={{ marginTop: 8 }}>
        <div style={{ fontWeight: 600, color }}>{title} ({list.length})</div>
        <ul style={{ margin: "4px 0 0", paddingLeft: 18, fontSize: "0.85rem" }}>
          {list.slice(0, 10).map((i, idx) => (
            <li key={idx} style={{ marginBottom: 6 }}>
              <span>{i.message}</span>
              {i.line !== undefined && <span style={{ color: "var(--text-muted)" }}> [{t("import.line", { n: i.line })}]</span>}
              {i.hint && (
                <div style={{ color: "var(--text-muted)" }}>
                  <em>{t("import.hint")}:</em> {i.hint}
                </div>
              )}
              {i.example && (
                <pre style={{ margin: "4px 0", padding: 6, background: "var(--surface-raised)", overflowX: "auto", fontSize: "0.75rem" }}>
                  <strong>{t("import.example")}:</strong>{"\n"}{i.example}
                </pre>
              )}
            </li>
          ))}
          {list.length > 10 && <li>… +{list.length - 10}</li>}
        </ul>
      </div>
    );
  return (
    <div data-testid="import-issues">
      {render(errors, "#ef4444", t("import.errors"))}
      {render(warnings, "#b45309", t("import.warnings"))}
    </div>
  );
}
