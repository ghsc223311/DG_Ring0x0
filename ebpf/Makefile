CLANG ?= clang
CC = gcc
CFLAGS ?= -O2 -g
BPF_FLAGS = -O2 -g -target bpf -D__TARGET_ARCH_x86 -I/usr/include/$(shell $(CC) -dumpmachine)
MODULES = cpu memory io network syscall
OBJECTS = $(addprefix build/,$(addsuffix .blob.o,$(MODULES)))

all: build/collector

build/%.bpf.o: %.bpf.c common.h metrics.h
	mkdir -p build
	$(CLANG) $(CPPFLAGS) $(BPF_FLAGS) -Wall -Werror -c $< -o $@

build/%.blob.o: build/%.bpf.o
	cd build && $(LD) -r -b binary $*.bpf.o -o $*.blob.o

build/names.h: Makefile
	mkdir -p build
	$(CC) -dM -E -include asm/unistd_64.h - </dev/null | awk '/^#define __NR_[a-zA-Z0-9_]+ [0-9]+$$/ && $$3 < 512 { printf "[%d] = \"%s\",\n", $$3, substr($$2,6) }' > $@
	test -s $@

../core/ebpf-collector: collector.c syscall.c syscall.h metrics.h build/names.h $(OBJECTS)
	mkdir -p ../core
	$(CC) $(CPPFLAGS) $(CFLAGS) -Wall -Wextra -Werror -Wl,-z,noexecstack -o $@ collector.c syscall.c $(OBJECTS) $(LDLIBS) -lbpf

build/collector: ../core/ebpf-collector
	cp $< $@

.SECONDARY:
.PHONY: all
