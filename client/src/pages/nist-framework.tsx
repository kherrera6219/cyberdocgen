import { useMemo } from "react";
import { Shield } from "lucide-react";
import {
  ComplianceFrameworkPage,
  type ComplianceControlGroup,
} from "@/components/ComplianceFrameworkPage";
import { initialNISTFunctions } from "@/data/frameworks/nist";

export default function NISTFramework() {
  const nistGroups = useMemo<ComplianceControlGroup[]>(
    () =>
      initialNISTFunctions.map((func) => ({
        id: func.id,
        name: func.name,
        description: func.description,
        icon: func.icon,
        controls: func.categories.flatMap((category) =>
          category.subcategories.map((sub) => ({
            id: sub.id,
            name: sub.name,
            description: sub.description,
            status: sub.status,
            evidenceStatus: sub.evidenceStatus,
            lastUpdated: sub.lastUpdated,
            categoryName: `${category.id} ${category.name}`,
            implementationTier: sub.implementationTier,
          }))
        ),
      })),
    []
  );

  return (
    <ComplianceFrameworkPage
      frameworkKey="nist"
      spreadsheetFramework="NIST CSF"
      title="NIST Cybersecurity Framework"
      subtitle="Identify, Protect, Detect, Respond, and Recover Core Functions"
      progressDescription="Track your organization's NIST Cybersecurity Framework implementation status"
      icon={Shield}
      iconClassName="text-emerald-600"
      groupLabel="Function"
      groups={nistGroups}
      filterTestId="select-function-filter"
      accordionTestIdPrefix="accordion-function"
    />
  );
}
