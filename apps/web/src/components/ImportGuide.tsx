import { useI18n } from "../lib/i18n";

/** Explains the four input types, accepted formats and what happens after import. */
export function ImportGuide({ dataType }: { dataType: string }) {
  const { t } = useI18n();
  const kinds = ["dialogue", "sentence", "document", "generic"] as const;
  return (
    <details className="card" open style={{ marginBottom: "1rem" }} data-testid="import-guide">
      <summary style={{ fontWeight: 600, cursor: "pointer" }}>{t("import.guide.title")}</summary>
      <ul style={{ margin: "0.5rem 0", paddingLeft: 18, fontSize: "0.88rem" }}>
        {kinds.map((k) => (
          <li key={k} style={{ marginBottom: 4, fontWeight: k === dataType ? 600 : 400 }}>
            {t(`import.guide.${k}`)}
          </li>
        ))}
      </ul>
      <p style={{ fontSize: "0.85rem", color: "var(--text-muted)", margin: "0.25rem 0" }}>{t("import.guide.formats")}</p>
      <p style={{ fontSize: "0.85rem", color: "var(--text-muted)", margin: "0.25rem 0" }}>{t("import.guide.after")}</p>
    </details>
  );
}
