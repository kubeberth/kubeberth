package k8s

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"sync"

	"github.com/kubeberth/kubeberth/internal/store"
	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

type UsageMetrics struct {
	CPURequestMilli int64 `json:"cpuRequestMilli"`
	CPULimitMilli   int64 `json:"cpuLimitMilli"`
	CPUActualMilli  int64 `json:"cpuActualMilli"`
	MemRequestBytes int64 `json:"memRequestBytes"`
	MemLimitBytes   int64 `json:"memLimitBytes"`
	MemActualBytes  int64 `json:"memActualBytes"`
	StorageBytes    int64 `json:"storageBytes"`
	PodCount        int   `json:"podCount"`
	RunningPods     int   `json:"runningPods"`
	WorkloadCount   int   `json:"workloadCount"`
}

func (u *UsageMetrics) add(o UsageMetrics) {
	u.CPURequestMilli += o.CPURequestMilli
	u.CPULimitMilli += o.CPULimitMilli
	u.CPUActualMilli += o.CPUActualMilli
	u.MemRequestBytes += o.MemRequestBytes
	u.MemLimitBytes += o.MemLimitBytes
	u.MemActualBytes += o.MemActualBytes
	u.StorageBytes += o.StorageBytes
	u.PodCount += o.PodCount
	u.RunningPods += o.RunningPods
	u.WorkloadCount += o.WorkloadCount
}

type TeamUsage struct {
	TeamID            string       `json:"teamId"`
	TeamName          string       `json:"teamName"`
	SpaceCount        int          `json:"spaceCount"`
	MemberCount       int          `json:"memberCount"`
	Usage             UsageMetrics `json:"usage"`
	CPUQuotaMilli     int64        `json:"cpuQuotaMilli"`
	MemQuotaBytes     int64        `json:"memQuotaBytes"`
	StorageQuotaBytes int64        `json:"storageQuotaBytes"`
	MaxPods           int          `json:"maxPods"`
}

type MemberUsage struct {
	MemberID    string       `json:"memberId"`
	Username    string       `json:"username"`
	DisplayName string       `json:"displayName"`
	TeamID      string       `json:"teamId"`
	TeamName    string       `json:"teamName"`
	Usage       UsageMetrics `json:"usage"`
}

type SpaceUsage struct {
	SpaceID     string       `json:"spaceId"`
	SpaceName   string       `json:"spaceName"`
	ClusterID   string       `json:"clusterId"`
	ClusterName string       `json:"clusterName"`
	TeamID      string       `json:"teamId"`
	TeamName    string       `json:"teamName"`
	Namespace   string       `json:"namespace"`
	Usage       UsageMetrics `json:"usage"`
}

type UsageSummary struct {
	ClusterFilter  string        `json:"clusterFilter,omitempty"`
	HasLiveMetrics bool          `json:"hasLiveMetrics"`
	Total          UsageMetrics  `json:"total"`
	Teams          []TeamUsage   `json:"teams"`
	Members        []MemberUsage `json:"members"`
	Spaces         []SpaceUsage  `json:"spaces"`
}

type podMetricsList struct {
	Items []struct {
		Metadata struct {
			Name      string `json:"name"`
			Namespace string `json:"namespace"`
		} `json:"metadata"`
		Containers []struct {
			Usage struct {
				CPU    string `json:"cpu"`
				Memory string `json:"memory"`
			} `json:"usage"`
		} `json:"containers"`
	} `json:"items"`
}

const usageMaxConcurrentK8s = 8

type usageNamespaceSnapshot struct {
	pods *corev1.PodList
	pvcs *corev1.PersistentVolumeClaimList
	rss  *appsv1.ReplicaSetList
	deps *appsv1.DeploymentList
	sts  *appsv1.StatefulSetList
	ds   *appsv1.DaemonSetList
	cjs  *batchv1.CronJobList
}

// ComputeUsageSummary aggregates live CPU/Memory/Storage/Pod usage per Team, Member, and Space.
// Pass clusterFilter="" to aggregate across all clusters, or a specific clusterID to scope to one cluster.
func (m *Manager) ComputeUsageSummary(
	ctx context.Context,
	clusterFilter string,
	clusters []*store.Cluster,
	teams []*store.Team,
	members []*store.Member,
	spaces []*store.Space,
	allAttrs map[string][]*store.ResourceAttribution,
) *UsageSummary {
	summary := &UsageSummary{
		ClusterFilter: clusterFilter,
		Teams:         make([]TeamUsage, 0, len(teams)),
		Members:       make([]MemberUsage, 0, len(members)),
		Spaces:        make([]SpaceUsage, 0, len(spaces)),
	}

	teamMap := map[string]*TeamUsage{}
	teamNames := map[string]string{}
	for _, t := range teams {
		teamNames[t.ID] = t.Name
		tu := &TeamUsage{
			TeamID:            t.ID,
			TeamName:          t.Name,
			CPUQuotaMilli:     parseMilli(t.Quota.CPULimit),
			MemQuotaBytes:     parseBytes(t.Quota.MemoryLimit),
			StorageQuotaBytes: parseBytes(t.Quota.StorageLimit),
			MaxPods:           t.Quota.MaxPods,
		}
		teamMap[t.ID] = tu
	}

	memberMap := map[string]*MemberUsage{}
	for _, mem := range members {
		if tu, ok := teamMap[mem.TeamID]; ok {
			tu.MemberCount++
		}
		memberMap[mem.ID] = &MemberUsage{
			MemberID:    mem.ID,
			Username:    mem.Username,
			DisplayName: mem.DisplayName,
			TeamID:      mem.TeamID,
			TeamName:    teamNames[mem.TeamID],
		}
	}

	clusterMap := map[string]*store.Cluster{}
	for _, c := range clusters {
		if clusterFilter != "" && c.ID != clusterFilter {
			continue
		}
		clusterMap[c.ID] = c
	}

	clusterOrder := make([]string, 0, len(clusterMap))
	spacesByCluster := map[string][]*store.Space{}
	for _, sp := range spaces {
		if clusterFilter != "" && sp.ClusterID != clusterFilter {
			continue
		}
		if _, exists := spacesByCluster[sp.ClusterID]; !exists {
			clusterOrder = append(clusterOrder, sp.ClusterID)
		}
		spacesByCluster[sp.ClusterID] = append(spacesByCluster[sp.ClusterID], sp)
		if tu, ok := teamMap[sp.TeamID]; ok {
			tu.SpaceCount++
		}
	}

	var mu sync.Mutex
	var clusterWG sync.WaitGroup
	sem := make(chan struct{}, usageMaxConcurrentK8s)

	runBounded := func(fn func()) {
		if ctx.Err() != nil {
			return
		}
		select {
		case sem <- struct{}{}:
		case <-ctx.Done():
			return
		}
		defer func() { <-sem }()
		if ctx.Err() != nil {
			return
		}
		fn()
	}

	for _, cid := range clusterOrder {
		c := clusterMap[cid]
		if c == nil {
			continue
		}
		if ctx.Err() != nil {
			break
		}
		cc, err := m.GetClient(c)
		if err != nil {
			continue
		}
		cSpaces := spacesByCluster[cid]

		clusterWG.Add(1)
		go func(cid string, c *store.Cluster, cc *ClusterClient, cSpaces []*store.Space) {
			defer clusterWG.Done()

			attrMap := map[string]*store.ResourceAttribution{}
			nsHasDeployAttr := map[string]bool{}
			for _, a := range allAttrs[cid] {
				key := fmt.Sprintf("%s/%s/%s/%s", a.Namespace, a.APIGroup, a.Resource, a.Name)
				attrMap[key] = a
				if a.APIGroup == "apps" && a.Resource == "deployments" && a.Namespace != "" {
					nsHasDeployAttr[a.Namespace] = true
				}
			}

			// Group spaces by physical namespace within this cluster so alias spaces
			// reuse one per-request namespace fetch instead of duplicating K8s calls.
			nsOrder := make([]string, 0, len(cSpaces))
			spacesByNS := map[string][]*store.Space{}
			for _, sp := range cSpaces {
				if _, exists := spacesByNS[sp.Namespace]; !exists {
					nsOrder = append(nsOrder, sp.Namespace)
				}
				spacesByNS[sp.Namespace] = append(spacesByNS[sp.Namespace], sp)
			}

			livePodMetrics := map[string][2]int64{}
			hasLiveMetrics := false
			snapshots := make(map[string]*usageNamespaceSnapshot, len(nsOrder))
			for _, ns := range nsOrder {
				snapshots[ns] = &usageNamespaceSnapshot{}
			}

			var fetchWG sync.WaitGroup

			// Fetch cluster pod metrics concurrently with namespace inventory under the shared concurrency bound.
			fetchWG.Add(1)
			go func() {
				defer fetchWG.Done()
				runBounded(func() {
					if rawMetrics, err := cc.Clientset.RESTClient().Get().AbsPath("/apis/metrics.k8s.io/v1beta1/pods").DoRaw(ctx); err == nil {
						var ml podMetricsList
						if json.Unmarshal(rawMetrics, &ml) == nil {
							hasLiveMetrics = true
							for _, item := range ml.Items {
								var cpuM, memB int64
								for _, ctr := range item.Containers {
									cpuM += parseMilli(ctr.Usage.CPU)
									memB += parseBytes(ctr.Usage.Memory)
								}
								livePodMetrics[item.Metadata.Namespace+"/"+item.Metadata.Name] = [2]int64{cpuM, memB}
							}
						}
					}
				})
			}()

			for _, ns := range nsOrder {
				if ns == "" {
					// Never issue cluster-wide list calls for a space with an empty namespace.
					continue
				}
				snap := snapshots[ns]
				needRS := nsHasDeployAttr[ns]

				fetchWG.Add(6)
				go func(ns string, snap *usageNamespaceSnapshot) {
					defer fetchWG.Done()
					runBounded(func() { snap.pods, _ = cc.Clientset.CoreV1().Pods(ns).List(ctx, metav1.ListOptions{}) })
				}(ns, snap)
				go func(ns string, snap *usageNamespaceSnapshot) {
					defer fetchWG.Done()
					runBounded(func() {
						snap.pvcs, _ = cc.Clientset.CoreV1().PersistentVolumeClaims(ns).List(ctx, metav1.ListOptions{})
					})
				}(ns, snap)
				go func(ns string, snap *usageNamespaceSnapshot) {
					defer fetchWG.Done()
					runBounded(func() { snap.deps, _ = cc.Clientset.AppsV1().Deployments(ns).List(ctx, metav1.ListOptions{}) })
				}(ns, snap)
				go func(ns string, snap *usageNamespaceSnapshot) {
					defer fetchWG.Done()
					runBounded(func() { snap.sts, _ = cc.Clientset.AppsV1().StatefulSets(ns).List(ctx, metav1.ListOptions{}) })
				}(ns, snap)
				go func(ns string, snap *usageNamespaceSnapshot) {
					defer fetchWG.Done()
					runBounded(func() { snap.ds, _ = cc.Clientset.AppsV1().DaemonSets(ns).List(ctx, metav1.ListOptions{}) })
				}(ns, snap)
				go func(ns string, snap *usageNamespaceSnapshot) {
					defer fetchWG.Done()
					runBounded(func() { snap.cjs, _ = cc.Clientset.BatchV1().CronJobs(ns).List(ctx, metav1.ListOptions{}) })
				}(ns, snap)
				if needRS {
					fetchWG.Add(1)
					go func(ns string, snap *usageNamespaceSnapshot) {
						defer fetchWG.Done()
						runBounded(func() { snap.rss, _ = cc.Clientset.AppsV1().ReplicaSets(ns).List(ctx, metav1.ListOptions{}) })
					}(ns, snap)
				}
			}
			fetchWG.Wait()

			if hasLiveMetrics {
				mu.Lock()
				summary.HasLiveMetrics = true
				mu.Unlock()
			}

			for _, ns := range nsOrder {
				snap := snapshots[ns]
				rsToDeploy := map[string]string{}
				if snap.rss != nil {
					for _, rs := range snap.rss.Items {
						for _, ref := range rs.OwnerReferences {
							if ref.Kind == "Deployment" {
								rsToDeploy[rs.Namespace+"/"+rs.Name] = ref.Name
								break
							}
						}
					}
				}

				nsUsage := UsageMetrics{}
				perMember := map[string]*UsageMetrics{}
				ensureMem := func(uid string) *UsageMetrics {
					if uid == "" {
						return nil
					}
					if perMember[uid] == nil {
						perMember[uid] = &UsageMetrics{}
					}
					return perMember[uid]
				}

				if snap.deps != nil {
					nsUsage.WorkloadCount += len(snap.deps.Items)
					for _, d := range snap.deps.Items {
						if a := attrMap[fmt.Sprintf("%s/apps/deployments/%s", d.Namespace, d.Name)]; a != nil {
							if mem := ensureMem(a.CreatedByUserID); mem != nil {
								mem.WorkloadCount++
							}
						}
					}
				}
				if snap.sts != nil {
					nsUsage.WorkloadCount += len(snap.sts.Items)
					for _, s := range snap.sts.Items {
						if a := attrMap[fmt.Sprintf("%s/apps/statefulsets/%s", s.Namespace, s.Name)]; a != nil {
							if mem := ensureMem(a.CreatedByUserID); mem != nil {
								mem.WorkloadCount++
							}
						}
					}
				}
				if snap.ds != nil {
					nsUsage.WorkloadCount += len(snap.ds.Items)
					for _, d := range snap.ds.Items {
						if a := attrMap[fmt.Sprintf("%s/apps/daemonsets/%s", d.Namespace, d.Name)]; a != nil {
							if mem := ensureMem(a.CreatedByUserID); mem != nil {
								mem.WorkloadCount++
							}
						}
					}
				}
				if snap.cjs != nil {
					nsUsage.WorkloadCount += len(snap.cjs.Items)
					for _, cj := range snap.cjs.Items {
						if a := attrMap[fmt.Sprintf("%s/batch/cronjobs/%s", cj.Namespace, cj.Name)]; a != nil {
							if mem := ensureMem(a.CreatedByUserID); mem != nil {
								mem.WorkloadCount++
							}
						}
					}
				}

				if snap.pvcs != nil {
					for _, p := range snap.pvcs.Items {
						var sz int64
						if req, ok := p.Spec.Resources.Requests[corev1.ResourceStorage]; ok {
							sz = req.Value()
						}
						nsUsage.StorageBytes += sz
						a := attrMap[fmt.Sprintf("%s//persistentvolumeclaims/%s", p.Namespace, p.Name)]
						if a == nil {
							a = resolveOwnerAttribution(p.Namespace, p.OwnerReferences, rsToDeploy, attrMap)
						}
						if a != nil {
							if mem := ensureMem(a.CreatedByUserID); mem != nil {
								mem.StorageBytes += sz
							}
						}
					}
				}

				if snap.pods != nil {
					for _, p := range snap.pods.Items {
						if p.Status.Phase == corev1.PodSucceeded || p.Status.Phase == corev1.PodFailed {
							continue
						}
						var pm UsageMetrics
						pm.PodCount = 1
						if p.Status.Phase == corev1.PodRunning {
							pm.RunningPods = 1
						}
						for _, ctr := range p.Spec.Containers {
							if cpuReq, ok := ctr.Resources.Requests[corev1.ResourceCPU]; ok {
								pm.CPURequestMilli += cpuReq.MilliValue()
							}
							if cpuLim, ok := ctr.Resources.Limits[corev1.ResourceCPU]; ok {
								pm.CPULimitMilli += cpuLim.MilliValue()
							}
							if memReq, ok := ctr.Resources.Requests[corev1.ResourceMemory]; ok {
								pm.MemRequestBytes += memReq.Value()
							}
							if memLim, ok := ctr.Resources.Limits[corev1.ResourceMemory]; ok {
								pm.MemLimitBytes += memLim.Value()
							}
						}
						if live, ok := livePodMetrics[p.Namespace+"/"+p.Name]; ok {
							pm.CPUActualMilli += live[0]
							pm.MemActualBytes += live[1]
						}

						nsUsage.add(pm)

						a := attrMap[fmt.Sprintf("%s//pods/%s", p.Namespace, p.Name)]
						if a == nil {
							a = resolveOwnerAttribution(p.Namespace, p.OwnerReferences, rsToDeploy, attrMap)
						}
						if a != nil {
							if mem := ensureMem(a.CreatedByUserID); mem != nil {
								mem.add(pm)
							}
						}
					}
				}

				for _, space := range spacesByNS[ns] {
					su := SpaceUsage{
						SpaceID:     space.ID,
						SpaceName:   space.Name,
						ClusterID:   c.ID,
						ClusterName: c.Name,
						TeamID:      space.TeamID,
						TeamName:    teamNames[space.TeamID],
						Namespace:   space.Namespace,
						Usage:       nsUsage,
					}
					mu.Lock()
					summary.Spaces = append(summary.Spaces, su)
					summary.Total.add(su.Usage)
					if tu, ok := teamMap[space.TeamID]; ok {
						tu.Usage.add(su.Usage)
					}
					for uid, u := range perMember {
						if muItem, ok := memberMap[uid]; ok {
							muItem.Usage.add(*u)
						}
					}
					mu.Unlock()
				}
			}
		}(cid, c, cc, cSpaces)
	}
	clusterWG.Wait()

	for _, t := range teamMap {
		summary.Teams = append(summary.Teams, *t)
	}
	for _, mem := range memberMap {
		summary.Members = append(summary.Members, *mem)
	}

	sort.Slice(summary.Teams, func(i, j int) bool {
		if summary.Teams[i].Usage.CPURequestMilli != summary.Teams[j].Usage.CPURequestMilli {
			return summary.Teams[i].Usage.CPURequestMilli > summary.Teams[j].Usage.CPURequestMilli
		}
		if summary.Teams[i].Usage.PodCount != summary.Teams[j].Usage.PodCount {
			return summary.Teams[i].Usage.PodCount > summary.Teams[j].Usage.PodCount
		}
		return summary.Teams[i].TeamID < summary.Teams[j].TeamID
	})
	sort.Slice(summary.Members, func(i, j int) bool {
		if summary.Members[i].Usage.CPURequestMilli != summary.Members[j].Usage.CPURequestMilli {
			return summary.Members[i].Usage.CPURequestMilli > summary.Members[j].Usage.CPURequestMilli
		}
		if summary.Members[i].Usage.PodCount != summary.Members[j].Usage.PodCount {
			return summary.Members[i].Usage.PodCount > summary.Members[j].Usage.PodCount
		}
		return summary.Members[i].MemberID < summary.Members[j].MemberID
	})
	sort.Slice(summary.Spaces, func(i, j int) bool {
		if summary.Spaces[i].SpaceName != summary.Spaces[j].SpaceName {
			return summary.Spaces[i].SpaceName < summary.Spaces[j].SpaceName
		}
		return summary.Spaces[i].SpaceID < summary.Spaces[j].SpaceID
	})

	return summary
}

func parseMilli(s string) int64 {
	if s == "" {
		return 0
	}
	q, err := resource.ParseQuantity(s)
	if err != nil {
		return 0
	}
	return q.MilliValue()
}

func parseBytes(s string) int64 {
	if s == "" {
		return 0
	}
	q, err := resource.ParseQuantity(s)
	if err != nil {
		return 0
	}
	return q.Value()
}
