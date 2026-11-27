#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
g++ -std=c++20 -O1 -pthread -Wall -Iinclude -I3rdparty/boost/include \
    checks/ice-servers-check.cpp src/webrtc/ice-servers.cpp src/core/machine-config.cpp -o /tmp/ice-servers-check
/tmp/ice-servers-check
