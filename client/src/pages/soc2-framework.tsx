import { Shield } from "lucide-react";
import { ComplianceFrameworkPage } from "@/components/ComplianceFrameworkPage";
import { initialTrustServicePrinciples } from "@/data/frameworks/soc2";

export default function SOC2Framework() {
  return (
    <ComplianceFrameworkPage
      frameworkKey="soc2"
      spreadsheetFramework="SOC 2"
      title="SOC 2 Type II Framework"
      subtitle="AICPA Trust Services Criteria (Security, Availability, Processing Integrity, Confidentiality, Privacy)"
      progressDescription="Track your organization's SOC 2 Type II Trust Services Criteria readiness"
      icon={Shield}
      iconClassName="text-indigo-600"
      groupLabel="Principle"
      groups={initialTrustServicePrinciples}
      filterTestId="select-principle-filter"
      accordionTestIdPrefix="accordion-principle"
    />
  );
}
