# CI cluster cost model (us-west-2, list prices Dec 2026). All $/month (30.4 d).
D=30.4
sc={ # runs/day, exec job-min/run, jobs/run, spot $/node-h, packing utilisation, egress-out GB/run, audit-log GB/mo
 "low":     dict(runs=50, jm=100, jobs=20, spot=0.145, util=0.70, out=0.2, logs=5),
 "expected":dict(runs=75, jm=175, jobs=35, spot=0.155, util=0.60, out=0.5, logs=15),
 "high":    dict(runs=100,jm=230, jobs=40, spot=0.175, util=0.50, out=1.5, logs=40),
}
OVH=1.5  # min per job: pod start, dind start, image pull, checkout
for n,s in sc.items():
    slot_min=s["runs"]*(s["jm"]+s["jobs"]*OVH)
    node_h=slot_min/60/2/s["util"]*D          # 2 runners per 8vCPU/32GiB node
    c={}
    c["eks control plane"]=0.10*730
    c["system nodes 2x t4g.large OD + 100 GiB gp3"]=2*0.0672*730+2*100*0.08
    c["spot CI nodes"]=node_h*s["spot"]
    c["CI node EBS 150GiB gp3"]=node_h*150*0.08/730
    c["NAT: 2x fck-nat c7gn.medium + 2 IPv4"]=2*0.0624*730+2*0.005*730+2*8*0.08
    c["egress to internet"]=max(0,s["out"]*s["runs"]*D-100)*0.09
    c["cross-AZ (node<->NAT same AZ) ~0"]=0
    c["GuardDuty runtime (8 vCPU/node)"]=node_h*8/730*1.50
    c["GuardDuty EKS audit (~1M ev/GB)"]=s["logs"]*1.73
    c["CloudWatch audit logs ingest+store"]=s["logs"]*0.50+s["logs"]*0.03
    c["ECR pull-through storage 30 GiB"]=30*0.10
    c["GuardDuty agent VPC endpoint (2 AZ)"]=2*0.01*730
    c["Budgets/SQS/KMS misc"]=3
    tot=sum(c.values())
    hosted_list=s["runs"]*(s["jm"]+s["jobs"]*0.5)*D*0.012   # 4-core rate, per-job rounding
    print(f"\n## {n}: {s['runs']} runs/d, {s['jm']} job-min/run -> {node_h:,.0f} node-h/mo")
    for k,v in c.items(): print(f"  {k:52s} ${v:8,.0f}")
    print(f"  {'TOTAL':52s} ${tot:8,.0f}   (GitHub-hosted list-price equiv @ $0.012/4-core-min: ${hosted_list:,.0f}; actual for this public repo: $0)")
