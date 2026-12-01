cmake_minimum_required(VERSION 3.16)
project(speedy_rhythm_engine LANGUAGES CXX)
add_executable(rhythm_engine rhythm_engine.cpp bindings.cpp)
target_compile_features(rhythm_engine PRIVATE cxx_std_17)
target_link_options(rhythm_engine PRIVATE
  "--bind"
  "-O3"
  "-sMODULARIZE=1"
  "-sEXPORT_NAME=createRhythmEngine"
  "-sALLOW_MEMORY_GROWTH=1"
  "-sENVIRONMENT=web"
  "-sFILESYSTEM=0"
  "-sASSERTIONS=0"
)
set_target_properties(rhythm_engine PROPERTIES SUFFIX ".js")
