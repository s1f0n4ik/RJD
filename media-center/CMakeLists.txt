# CMakeLists.txt для media-center с GStreamer 1.28

cmake_minimum_required(VERSION 3.18)

# Версия ядра — номер выпуска системы: её показывают «Устройства». Сборка из репозитория читает VERSION в его корне,
# сборка залитых на плату исходников и выпуск передают номер через -DVARAN_VERSION (у выпуска из грязного дерева — 1.0.1-dirty)
if(NOT VARAN_VERSION AND EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/../VERSION")
    file(STRINGS "${CMAKE_CURRENT_SOURCE_DIR}/../VERSION" VARAN_VERSION LIMIT_COUNT 1)
    string(STRIP "${VARAN_VERSION}" VARAN_VERSION)
endif()
string(REGEX MATCH "^[0-9]+\\.[0-9]+\\.[0-9]+" VARAN_VERSION_NUMBER "${VARAN_VERSION}")
if(NOT VARAN_VERSION_NUMBER)
    message(FATAL_ERROR "Нет номера выпуска: передайте -DVARAN_VERSION=1.2.3 или соберите из репозитория с файлом VERSION")
endif()
project(media-center VERSION ${VARAN_VERSION_NUMBER} LANGUAGES C CXX)

# Стандарт C++
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

configure_file(
    ${CMAKE_SOURCE_DIR}/version.h.in
    ${CMAKE_BINARY_DIR}/generated/version.h
    @ONLY
)

# Исходники
file(GLOB_RECURSE SRC_FILES
    ${CMAKE_CURRENT_SOURCE_DIR}/src/*.cc
    ${CMAKE_CURRENT_SOURCE_DIR}/src/*.cpp
    ${CMAKE_CURRENT_SOURCE_DIR}/src/pipelines/*.cc
    ${CMAKE_CURRENT_SOURCE_DIR}/src/pipelines/*.cpp
    ${CMAKE_CURRENT_SOURCE_DIR}/src/main-server/*.cc
    ${CMAKE_CURRENT_SOURCE_DIR}/src/main-server/*.cpp
    ${CMAKE_CURRENT_SOURCE_DIR}/src/bird-view/*.cc
    ${CMAKE_CURRENT_SOURCE_DIR}/src/bird-view/*.cpp
    ${CMAKE_CURRENT_SOURCE_DIR}/src/calibration/*.cc
    ${CMAKE_CURRENT_SOURCE_DIR}/src/calibration/*.cpp
    ${CMAKE_CURRENT_SOURCE_DIR}/src/utility/*.cc
    ${CMAKE_CURRENT_SOURCE_DIR}/src/utility/*.cpp
    ${CMAKE_CURRENT_SOURCE_DIR}/src/core/*.cc
    ${CMAKE_CURRENT_SOURCE_DIR}/src/core/*.cpp
    ${CMAKE_CURRENT_SOURCE_DIR}/src/neural/*.cc
    ${CMAKE_CURRENT_SOURCE_DIR}/src/neural/*.cpp
    ${CMAKE_CURRENT_SOURCE_DIR}/src/gateway/*.cc
    ${CMAKE_CURRENT_SOURCE_DIR}/src/gateway/*.cpp
    ${CMAKE_CURRENT_SOURCE_DIR}/src/journal/*.cc
    ${CMAKE_CURRENT_SOURCE_DIR}/src/journal/*.cpp
)

# OpenCV
find_package(OpenCV REQUIRED)

# SQLite3 — журнал обнаружений пишет напрямую в БД (пакет libsqlite3-dev).
find_package(SQLite3 REQUIRED)

# Pkg-config
find_package(PkgConfig REQUIRED)

# Требуются пакеты: libprotobuf-dev protobuf-compiler libgrpc++-dev
#                   protobuf-compiler-grpc
find_package(Protobuf REQUIRED)
pkg_check_modules(GRPCPP REQUIRED IMPORTED_TARGET grpc++)
find_program(GRPC_CPP_PLUGIN grpc_cpp_plugin REQUIRED)

# Генерация protobuf + gRPC из proto/*.proto в build-дерево
set(PROTO_DIR ${CMAKE_CURRENT_BINARY_DIR}/generated-proto)
file(MAKE_DIRECTORY ${PROTO_DIR})

set(PROTO_OUTPUTS)
foreach(PROTO_NAME frame-ingress detection-ingress)
    set(PROTO_FILE ${CMAKE_CURRENT_SOURCE_DIR}/proto/${PROTO_NAME}.proto)
    set(PROTO_GENERATED
        ${PROTO_DIR}/${PROTO_NAME}.pb.cc
        ${PROTO_DIR}/${PROTO_NAME}.grpc.pb.cc
        ${PROTO_DIR}/${PROTO_NAME}.pb.h
        ${PROTO_DIR}/${PROTO_NAME}.grpc.pb.h)
    add_custom_command(
        OUTPUT ${PROTO_GENERATED}
        COMMAND ${Protobuf_PROTOC_EXECUTABLE}
            --proto_path=${CMAKE_CURRENT_SOURCE_DIR}/proto
            --cpp_out=${PROTO_DIR}
            --grpc_out=${PROTO_DIR}
            --plugin=protoc-gen-grpc=${GRPC_CPP_PLUGIN}
            ${PROTO_FILE}
        DEPENDS ${PROTO_FILE}
        COMMENT "Generating gRPC/protobuf from ${PROTO_NAME}.proto"
        VERBATIM
    )
    list(APPEND PROTO_OUTPUTS ${PROTO_GENERATED})
endforeach()

add_library(mc-proto STATIC ${PROTO_OUTPUTS})
target_include_directories(mc-proto PUBLIC ${PROTO_DIR})
target_link_libraries(mc-proto PUBLIC protobuf::libprotobuf PkgConfig::GRPCPP)

# GStreamer 1.28 — явно через pkg-config
set(ENV{PKG_CONFIG_PATH} "/opt/gstreamer-1.28/lib/aarch64-linux-gnu/pkgconfig:$ENV{PKG_CONFIG_PATH}")

pkg_check_modules(GST_ALL REQUIRED
    gstreamer-1.0
    gstreamer-base-1.0
    gstreamer-app-1.0
    gstreamer-video-1.0
    gstreamer-allocators-1.0
    gstreamer-pbutils-1.0
    gstreamer-webrtc-1.0
    gstreamer-gl-1.0
    gstreamer-sdp-1.0
)

set(RKNN_INCLUDE_DIR ${CMAKE_SOURCE_DIR}/3rdparty/rknn/include)
set(RKNN_LIB_DIR ${CMAKE_SOURCE_DIR}/3rdparty/rknn/lib)

include_directories(
    ${RKNN_INCLUDE_DIR}
)

link_directories(
    ${GST_ALL_LIBRARY_DIRS}
    ${RKNN_LIB_DIR}
)

pkg_check_modules(EGL REQUIRED egl)
pkg_check_modules(GLESV2 REQUIRED glesv2)
pkg_check_modules(GBM REQUIRED gbm)

#include_directories(${GL_INCLUDE_DIRS})
#link_directories(${GL_LIBRARY_DIRS})

# Потоки
if (CMAKE_SYSTEM_NAME STREQUAL "Linux")
    set(THREADS_PREFER_PTHREAD_FLAG ON)
    find_package(Threads REQUIRED)
endif()

# glm
set(GLM ${CMAKE_SOURCE_DIR}/3rdparty/glm)

# tinygltf (header-only, разбор .glb моделей surround view)
set(TINYGLTF ${CMAKE_SOURCE_DIR}/3rdparty/tinygltf)

# Boost (локальная папка 3rdparty/boost)
set(BOOST_ROOT ${CMAKE_SOURCE_DIR}/3rdparty/boost)
set(BOOST_INCLUDEDIR ${BOOST_ROOT}/include)
set(BOOST_LIBRARYDIR ${BOOST_ROOT}/lib)

# Создание исполняемого файла
add_executable(${PROJECT_NAME} ${SRC_FILES})

# Директории для include
target_include_directories(${PROJECT_NAME} PRIVATE
    ${CMAKE_CURRENT_SOURCE_DIR}/include
    ${CMAKE_CURRENT_SOURCE_DIR}/generated
    ${CMAKE_BINARY_DIR}/generated
    ${PROTO_DIR}
    ${GST_ALL_INCLUDE_DIRS}
    ${BOOST_INCLUDEDIR}
    ${GBM_INCLUDE_DIRS}
    ${GLM}
    ${TINYGLTF}
)

# Линковка библиотек
target_link_libraries(${PROJECT_NAME}
    ${GST_ALL_LIBRARIES}
    ${EGL_LIBRARIES}
    ${GLESV2_LIBRARIES}
    ${GST_GL_LIBRARIES}
    ${GBM_LIBRARIES}
    Threads::Threads
    opencv_core
    opencv_imgproc
    opencv_imgcodecs
    opencv_videoio
    opencv_highgui
    opencv_calib3d
    ${BOOST_LIBRARYDIR}/libboost_json.a
    ${BOOST_LIBRARYDIR}/libboost_filesystem.a
    ${BOOST_LIBRARYDIR}/libboost_thread.a
    mc-proto
    rknnrt
    SQLite::SQLite3
)

# Копирование шейдеров в папку с билдом
file(COPY ${CMAKE_SOURCE_DIR}/shaders DESTINATION ${CMAKE_BINARY_DIR})

# Неустойчивая API GStreamer
add_definitions(-DGST_USE_UNSTABLE_API)

# Проверка версии GStreamer во время компиляции
message(STATUS "Using GStreamer version: ${GST_ALL_VERSION}")

