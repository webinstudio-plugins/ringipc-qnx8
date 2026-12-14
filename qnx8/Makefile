# QNX SDP 8.0 Cross-Compilation Makefile (qcc aarch64le / x86_64)
ARCH ?= aarch64le
QCC  := qcc -Vgcc_nto$(ARCH)
CFLAGS := -std=c11 -O2 -Wall -Wextra -Werror -I../include -D__QNX__
LDFLAGS := -lsecpol

all: ringipc_resmgr ringipc_client_example

ringipc_resmgr: ../src/ringipc_core.c ../src/qnx8/ringipc_resmgr.c
	$(QCC) $(CFLAGS) -o $@ $^ $(LDFLAGS)

ringipc_client_example: ../src/ringipc_core.c ../src/qnx8/ringipc_client_example.c
	$(QCC) $(CFLAGS) -o $@ $^

secpol: ringipc.secpol
	secpolcompile -i ringipc.secpol -o ringipc.secpol.bin

ifs: ringipc_resmgr ringipc_client_example secpol
	mkifs -v ringipc_$(ARCH).build ringipc_$(ARCH).ifs

clean:
	rm -f ringipc_resmgr ringipc_client_example ringipc.secpol.bin ringipc_$(ARCH).ifs
