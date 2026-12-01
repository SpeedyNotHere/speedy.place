#pragma once
#include <array>
#include <cstddef>
#include <string>
#include <vector>
#include <utility>

namespace rhythm {
enum class NoteKind { Tap, Hold, Slide };
enum class NoteState { Waiting, Holding, Sliding, Done };
enum class Grade { None, Perfect, Great, Good, Miss };

struct Note {
  double hitTime = 0.0;
  int lane = 0;
  NoteKind kind = NoteKind::Tap;
  double duration = 0.0;
  NoteState state = NoteState::Waiting;
  Grade grade = Grade::None;
  bool judged = false;
  double progress = 0.0;
  std::vector<std::pair<double, int>> path;
};

class Engine {
public:
  Engine();
  void reset();
  void update(double time);
  bool pressLane(int lane, double time);
  void releaseLane(int lane, double time);
  void completeSlide(double completion, double time);
  std::size_t noteCount() const;
  Note note(std::size_t index) const;
  std::size_t pathSize(std::size_t index) const;
  double pathTime(std::size_t index, std::size_t point) const;
  int pathLane(std::size_t index, std::size_t point) const;
  int score() const;
  int combo() const;
  int maxCombo() const;
  int totalJudged() const;
  int judgementCount(Grade grade) const;
  double accuracy() const;
  static const char* gradeName(Grade grade);

private:
  std::vector<Note> notes_;
  std::array<bool, 3> pressed_{};
  std::array<int, 4> judgements_{};
  int score_ = 0;
  int combo_ = 0;
  int maxCombo_ = 0;
  int totalJudged_ = 0;
  double lastTime_ = 0.0;

  static Grade timingGrade(double delta);
  static Grade completionGrade(double fraction);
  void finish(Note& note, Grade grade);
  void buildChart();
};
}
