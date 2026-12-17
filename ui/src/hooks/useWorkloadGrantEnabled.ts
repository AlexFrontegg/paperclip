import { useQuery } from "@tanstack/react-query";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { queryKeys } from "@/lib/queryKeys";

/** Default-off setup gate for workload identity sign-in. Existing connections keep running. */
export function useWorkloadGrantEnabled() {
  const query = useQuery({
    queryKey: queryKeys.instance.experimentalSettings,
    queryFn: () => instanceSettingsApi.getExperimental(),
  });
  return query.data?.enableWorkloadAuthorizationGrant === true;
}
