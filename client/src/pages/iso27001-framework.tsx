import { Shield } from "lucide-react";
import { ComplianceFrameworkPage } from "@/components/ComplianceFrameworkPage";
import { initialControlDomains } from "@/data/frameworks/iso27001";

export default function ISO27001Framework() {
  return (
    <ComplianceFrameworkPage
      frameworkKey="iso27001"
      spreadsheetFramework="ISO 27001"
      title="ISO 27001:2022 Framework"
      subtitle="Annex A Information Security Controls"
      progressDescription="Track your organization's ISO 27001:2022 Annex A implementation status"
      icon={Shield}
      iconClassName="text-blue-600"
      groupLabel="Domain"
      groups={initialControlDomains}
      filterTestId="select-domain-filter"
      accordionTestIdPrefix="accordion-domain"
    />
  );
}
