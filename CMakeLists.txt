cmake_minimum_required(VERSION 3.16)
project(ringipc_qnx8 C)

set(CMAKE_C_STANDARD 11)
set(CMAKE_C_STANDARD_REQUIRED ON)
set(CMAKE_C_EXTENSIONS OFF)

find_package(Threads REQUIRED)
option(RINGIPC_ENABLE_HEAP_WRAP "Enable linker -Wl,--wrap=malloc zero-heap proof" OFF)

add_library(ringipc_core STATIC src/ringipc_core.c)
target_include_directories(ringipc_core PUBLIC ${CMAKE_CURRENT_SOURCE_DIR}/include)
target_compile_options(ringipc_core PRIVATE -Wall -Wextra -Werror -Wpedantic)

add_executable(test_ringipc_kernel tests/test_ringipc_kernel.c)
target_link_libraries(test_ringipc_kernel PRIVATE ringipc_core Threads::Threads)
target_compile_options(test_ringipc_kernel PRIVATE -Wall -Wextra -Werror)

if(RINGIPC_ENABLE_HEAP_WRAP)
    target_compile_definitions(test_ringipc_kernel PRIVATE RINGIPC_HEAP_WRAP=1)
    target_link_options(test_ringipc_kernel PRIVATE
        -Wl,--wrap=malloc
        -Wl,--wrap=calloc
        -Wl,--wrap=realloc
        -Wl,--wrap=free
    )
endif()

add_executable(bench_and_trace src/bench_and_trace.c)
target_link_libraries(bench_and_trace PRIVATE ringipc_core Threads::Threads)
target_compile_options(bench_and_trace PRIVATE -Wall -Wextra -Werror)

enable_testing()
add_test(NAME ringipc_lockfree_kernel COMMAND test_ringipc_kernel)
