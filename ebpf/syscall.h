#pragma once
#include <stdbool.h>

int prepare_calls(int cpus);
bool read_calls(int fd, int cpus);
void print_calls(bool targeted, bool paths);
int slow_detail(void *ctx, void *data, size_t size);
void release_calls(void);
