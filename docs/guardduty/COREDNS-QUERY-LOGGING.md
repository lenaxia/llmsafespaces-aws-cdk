# DRAFT: CoreDNS query logging (prod cluster `llmsafespaces`)

Status: **draft, not applied.** Needs the orchestrator's (thread 149) go.

## Why Resolver query logging is not enough

GuardDuty DNS findings (`UnauthorizedAccess:EC2/MetadataDNSRebind`,
`Trojan:EC2/PhishingDomainRequest!DNS`, ...) name the EC2 instance that sent
the query to the VPC resolver. Pods use CoreDNS (`dnsPolicy: ClusterFirst`),
and CoreDNS forwards cache misses upstream. So the finding names the node
running CoreDNS, not the pod that asked.

Route 53 Resolver query logging (stack `LlmSafeSpaces-GuardDutyAlerts`, log
group `/aws/vendedlogs/llmsafespaces-route53-resolver-prod-vpc`) has the same
limit. In the first 30 minutes after it was enabled (2027-01-01), 186 of 199
queries had `srcaddr` 10.42.4.229 or 10.42.10.158, the two CoreDNS pod IPs.
Resolver logs prove a name was looked up and when. Only CoreDNS knows
which pod IP asked.

## The change

CoreDNS here is the EKS-bootstrapped, self-managed deployment
(`eks/coredns:v1.11.4-eksbuild.39`, not an EKS add-on and not in any IaC repo).
Add the `log` plugin to the `.:53` server block of ConfigMap
`kube-system/coredns`. The `reload` plugin is already present, so CoreDNS
picks up the change within about 30 s without a restart.

```diff
 .:53 {
     errors
+    # One line per query: client pod IP, type, name, rcode, duration.
+    # Shipped by vector to Loki with the pod's other logs.
+    log . "{remote} {type} {name} {rcode} {duration}"
     health {
         lameduck 5s
       }
     ready
     kubernetes cluster.local in-addr.arpa ip6.arpa {
       pods insecure
       fallthrough in-addr.arpa ip6.arpa
     }
     prometheus :9153
     forward . /etc/resolv.conf
     cache 30
     loop
     reload
     loadbalance
 }
```

Apply (after approval only):

```bash
kubectl -n kube-system get cm coredns -o yaml > /tmp/coredns-before.yaml   # rollback copy
kubectl -n kube-system edit cm coredns                                      # add the log line
kubectl -n kube-system logs deploy/coredns --since=2m | head                # expect query lines
```

Rollback: `kubectl apply -f /tmp/coredns-before.yaml`.

## Before applying

1. **Volume.** Every query, including `*.cluster.local` lookups and ndots
   search-path expansions, becomes a log line in Loki. Measure first:
   `sum(rate(coredns_dns_requests_total[1h]))` in VictoriaMetrics, multiplied
   by about 80 bytes per line. Check Loki retention and disk (`loki-0` PVC).
2. **Privacy.** The lines hold user workspaces' DNS names. Keep them in Loki
   only (not exported), and give them the same retention as Resolver logs
   (30 days).
3. **Attribution recipe.** Match a GuardDuty DNS finding's domain and time to
   a CoreDNS `log` line, which gives the client IP. Map that IP to a pod from
   Loki pod logs or `kubectl get pods -o wide` at that time. For a workspace
   pod, the `user-id` label then gives the tenant.
4. **Durability.** This ConfigMap is not managed by IaC. An EKS version
   upgrade or an add-on adoption can overwrite it. The durable follow-up is
   to adopt CoreDNS as the EKS managed add-on, with the Corefile in
   `configurationValues`, from `lib/cluster-stack.ts`. That is a separate
   change to the prod cluster stack and needs its own review.
