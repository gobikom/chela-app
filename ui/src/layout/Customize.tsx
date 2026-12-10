import { useTranslation } from "react-i18next";
import { PageTabs } from "../ui/PageTabs";
import { useHeadingFocus, useSection } from "./AppShell";
import { Connectors } from "./Connectors";
import { Instructions } from "./Instructions";
import { Page } from "./screen";
import { Skills } from "./Skills";

export type CustomizeTab = "skills" | "instructions" | "connectors";

/** Customize (v6 P0-12): today's read-only Skills, Instructions and Connectors as page tabs. Nothing new is shown. */
export function Customize() {
  const { t } = useTranslation();
  const heading = useHeadingFocus();
  const { customizeTab, setCustomizeTab } = useSection();
  const tabs = [
    { id: "skills", label: t("skills.title") },
    { id: "instructions", label: t("instructions.title") },
    { id: "connectors", label: t("connectors.title") },
  ] as const;
  return (
    <Page title={t("customize.title")} intro={t("customize.intro")} heading={heading}>
      <PageTabs group="customize" label={t("customize.title")} tabs={tabs} active={customizeTab} onChange={setCustomizeTab}>
        {customizeTab === "skills" ? <Skills /> : customizeTab === "instructions" ? <Instructions /> : <Connectors />}
      </PageTabs>
    </Page>
  );
}
