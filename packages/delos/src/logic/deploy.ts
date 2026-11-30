import type { DeploymentReport, DeployUpdate } from "@cyclades/contract";

export function deploymentTransition(
  current: DeployUpdate,
  event: DeploymentReport,
): DeployUpdate | undefined {
  switch (event.type) {
    case "prepared": {
      if (current.state !== "preparing") return undefined;
      const { type: _type, ...preview } = event;
      return { ...current, state: "ready", preview };
    }
    case "started":
      return current.state === "deploying" ? current : undefined;
    case "finished":
      if (
        current.state !== "deploying" &&
        !(current.state === "preparing" && event.status === "failed")
      )
        return undefined;
      return { ...current, state: event.status, step: event.step };
    default: {
      const unreachable: never = event;
      return unreachable;
    }
  }
}
