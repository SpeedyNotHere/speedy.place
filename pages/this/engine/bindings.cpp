#include "rhythm_engine.hpp"
#include <emscripten/bind.h>
#include <string>
using namespace emscripten;
using rhythm::Engine;
using rhythm::Note;
using rhythm::NoteKind;
using rhythm::NoteState;
using rhythm::Grade;

EMSCRIPTEN_BINDINGS(rhythm_engine) {
  enum_<NoteKind>("NoteKind")
    .value("TAP", NoteKind::Tap).value("HOLD", NoteKind::Hold).value("SLIDE", NoteKind::Slide);
  enum_<NoteState>("NoteState")
    .value("WAITING", NoteState::Waiting).value("HOLDING", NoteState::Holding)
    .value("SLIDING", NoteState::Sliding).value("DONE", NoteState::Done);
  class_<Note>("Note")
    .property("hitTime", &Note::hitTime).property("lane", &Note::lane)
    .property("kind", &Note::kind).property("duration", &Note::duration)
    .property("state", &Note::state).property("grade", &Note::grade)
    .property("judged", &Note::judged).property("progress", &Note::progress);
  class_<Engine>("Engine")
    .constructor<>()
    .function("reset", &Engine::reset).function("update", &Engine::update)
    .function("pressLane", &Engine::pressLane).function("releaseLane", &Engine::releaseLane)
    .function("completeSlide", &Engine::completeSlide)
    .function("setGeometry", &Engine::setGeometry)
    .function("updateSlideProgress", &Engine::updateSlideProgress)
    .function("slideProgress", &Engine::slideProgress)
    .function("slideFailed", &Engine::slideFailed)
    .function("activeSlideIndex", &Engine::activeSlideIndex)
    .function("noteCount", &Engine::noteCount).function("note", &Engine::note)
    .function("pathSize", &Engine::pathSize).function("pathTime", &Engine::pathTime)
    .function("pathLane", &Engine::pathLane)
    .function("score", &Engine::score).function("combo", &Engine::combo)
    .function("maxCombo", &Engine::maxCombo).function("totalJudged", &Engine::totalJudged)
    .function("judgementCount", &Engine::judgementCount).function("accuracy", &Engine::accuracy);
  function("gradeName", optional_override([](Grade grade) {
    return std::string(Engine::gradeName(grade));
  }));
}
