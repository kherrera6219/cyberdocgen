import { Shield } from "lucide-react";
import { ComplianceFrameworkPage } from "@/components/ComplianceFrameworkPage";
import { initialControlFamilies } from "@/data/frameworks/fedramp";

export default function FedRAMPFramework() {
  return (
    <ComplianceFrameworkPage
      frameworkKey="fedramp"
      spreadsheetFramework="FedRAMP"
      title="FedRAMP Compliance Framework"
      subtitle="NIST SP 800-53 Rev 5 Controls across Low, Moderate, and High Impact Baselines"
      progressDescription="Track your organization's FedRAMP authorization baseline readiness"
      icon={Shield}
      iconClassName="text-amber-600"
      groupLabel="Family"
      groups={initialControlFamilies}
      showBaselineFilter
      filterTestId="select-family-filter"
      accordionTestIdPrefix="accordion-family"
    />
  );
}
