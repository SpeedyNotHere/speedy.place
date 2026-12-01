#include "rhythm_engine.hpp"
#include <cassert>
#include <iostream>
int main() {
  rhythm::Engine e;
  assert(e.noteCount() > 300);
  assert(e.score() == 0 && e.combo() == 0);
  const auto& n = e.note(0);
  assert(n.kind == rhythm::NoteKind::Slide);
  assert(e.pressLane(n.lane, n.hitTime));
  assert(e.note(0).state == rhythm::NoteState::Sliding);
  e.completeSlide(0.92, n.hitTime + 1.0);
  assert(e.judgementCount(rhythm::Grade::Perfect) == 1);
  assert(e.combo() == 1);
  std::cout << "notes=" << e.noteCount() << " score=" << e.score()
            << " accuracy=" << e.accuracy() << "\n";
}
