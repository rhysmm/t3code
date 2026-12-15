import type { PullRequestUpdateMethod } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { RefreshCwIcon } from "lucide-react";

import { Button } from "../ui/button";

export function PullRequestUpdateBranchButtons({
  methods,
  pending,
  onUpdate,
}: {
  readonly methods: ReadonlyArray<PullRequestUpdateMethod>;
  readonly pending: boolean;
  readonly onUpdate: (method: PullRequestUpdateMethod) => void;
}) {
  const gt = useGT();
  return methods.map((method) => (
    <Button
      key={method}
      size="xs"
      variant="outline"
      disabled={pending}
      onClick={() => onUpdate(method)}
    >
      <RefreshCwIcon aria-hidden className="size-3" />
      {method === "rebase" ? gt`Update with rebase` : gt`Update branch`}
    </Button>
  ));
}
