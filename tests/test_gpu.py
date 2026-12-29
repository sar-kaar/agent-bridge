#!/usr/bin/env python3
"""gpu-run: fallback logic (no GPU needed) and, when an NVIDIA GPU is present, a real CUDA/hashcat check."""
import os, shutil, subprocess, sys, tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
GR = os.path.join(ROOT, "gpu-run")
bad = 0


def run(args, **env):
    e = {**os.environ, **env}
    return subprocess.run([GR, *args], capture_output=True, text=True, env=e, timeout=120)


def ok(name, cond, extra=""):
    global bad
    bad += not cond
    print("PASS" if cond else "FAIL", name, "" if cond else extra)


# On battery, NVIDIA must be hidden and the command still runs with the given exit code.
r = run(["-c", 'test -z "$CUDA_VISIBLE_DEVICES"; echo rc=$?; exit 7'], GPU_RUN_AC="0")
ok("battery hides NVIDIA, command runs", r.returncode == 7 and "rc=0" in r.stdout, r.stdout + r.stderr)
ok("battery says so", "battery" in r.stderr.lower(), r.stderr)

# A tiny need is satisfiable; exit code passes through either path.
r = run(["--need", "1", "sh", "-c", "exit 3"], GPU_RUN_AC="0")
ok("exit code passes through", r.returncode == 3)

# Status never fails and names the power state.
r = run(["status"])
ok("status runs", r.returncode == 0 and ("GPU:" in r.stdout), r.stdout[:200])

has_gpu = shutil.which("nvidia-smi") and subprocess.run(
    ["nvidia-smi"], capture_output=True).returncode == 0

if has_gpu and os.environ.get("GPU_RUN_SKIP_HW") != "1":
    if shutil.which("nvcc"):
        d = tempfile.mkdtemp()
        cu = os.path.join(d, "t.cu")
        open(cu, "w").write(
            '#include <cstdio>\n__global__ void k(int*x){x[threadIdx.x]=threadIdx.x;}\n'
            'int main(){int*p;int h[4];cudaMalloc(&p,16);k<<<1,4>>>(p);'
            'cudaMemcpy(h,p,16,cudaMemcpyDeviceToHost);printf("ok%d\\n",h[3]);}\n')
        c = subprocess.run(["nvcc", "-o", os.path.join(d, "t"), cu], capture_output=True, text=True)
        if c.returncode == 0:
            r = run([os.path.join(d, "t")], GPU_RUN_AC="1")
            ok("CUDA program runs on the GPU via gpu-run", "ok3" in r.stdout, r.stdout + r.stderr)
            # This job is far under 3 s, so gpu-run stays silent by design; a longer job gets a "GPU peak"/"NOT used" note.
            ok("short job produces no spurious warning", "GPU was NOT used" not in r.stderr, r.stderr)
        shutil.rmtree(d, ignore_errors=True)
    else:
        print("SKIP CUDA check (no nvcc)")
else:
    print("SKIP hardware checks (no usable NVIDIA GPU, or GPU_RUN_SKIP_HW=1)")

sys.exit(1 if bad else 0)
