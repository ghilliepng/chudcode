import { T } from "./i18n";
import { ArrowLeftIcon, RefreshCwIcon } from "lucide-react";
import { useUsage } from "../usage/chudUsage";
import { UsageBurndownSection } from "../usage/UsageBurndown";
import { Button, ScrollArea, WorkspacePageContainer } from "./ui";

export function RoadmapBurndown({ now, back }: { now: number; back: () => void }) {
  const usage = useUsage();
  return (
    <ScrollArea className="min-h-0 min-w-0 flex-1" observeContent>
      <WorkspacePageContainer width="full">
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button size="xs" variant="outline" onClick={back}>
              <ArrowLeftIcon className="size-3.5" />
              <T>Back to tasks</T>
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={usage.isPending}
              onClick={() => void usage.refresh()}
            >
              <RefreshCwIcon className="size-3.5" />
              <T>Refresh usage</T>
            </Button>
          </div>
          {usage.isPartial && (
            <p className="text-xs text-muted-foreground">
              <T>Some environments have not reported usage yet.</T>
            </p>
          )}
          <UsageBurndownSection
            now={now}
            daily={usage.daily}
            pools={usage.pools}
          />
        </div>
      </WorkspacePageContainer>
    </ScrollArea>
  );
}
