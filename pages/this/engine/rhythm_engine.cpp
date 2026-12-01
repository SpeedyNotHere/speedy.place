#include "rhythm_engine.hpp"
#include <algorithm>
#include <cmath>
#include <limits>

namespace rhythm {
namespace {
constexpr double BPM = 150.0;
constexpr double BEAT = 60.0 / BPM;
constexpr double BAR_SECONDS = BEAT * 4.0;
constexpr double START_OFFSET = 2.0;
constexpr double NOTE_SPEED = 610.0;
constexpr int BAR_COUNT = 80;
using Step = std::pair<double, int>;
const std::array<std::vector<Step>, 12> PATTERNS = {{
  {{0,0},{1,1},{2,2},{3,1}},
  {{0,2},{.5,1},{1.5,0},{2.5,1},{3.5,2}},
  {{0,0},{.75,1},{1.5,2},{2.5,1},{3.25,0}},
  {{0,1},{1,0},{2,2},{2.5,1},{3.5,0}},
  {{0,2},{.5,0},{1.5,1},{2,2},{3,1}},
  {{0,0},{1,2},{1.5,1},{2.5,2},{3.5,0}},
  {{0,1},{.5,2},{1.5,0},{2.5,1},{3,2}},
  {{0,2},{1,1},{1.5,0},{2.5,1},{3.5,2}},
  {{0,0},{.5,1},{1.5,2},{2,0},{3,1}},
  {{0,1},{1,2},{1.5,0},{2.5,1},{3.5,2}},
  {{0,2},{.75,0},{1.75,1},{2.5,2},{3.25,1}},
  {{0,1},{.5,0},{1,2},{2,1},{3,0}}
}};
int gradeIndex(Grade g) { return static_cast<int>(g) - 1; }
}

Engine::Engine() { reset(); }

void Engine::reset() {
  notes_.clear(); pressed_.fill(false); judgements_.fill(0);
  score_ = combo_ = maxCombo_ = totalJudged_ = 0; lastTime_ = 0.0;
  slideProgress_=0;slideFailed_=false;slideOffPathSince_=-1;activeSlideIndex_=-1;
  buildChart();
}

void Engine::buildChart() {
  int holdCounter = 0;
  for (int bar = 0; bar < BAR_COUNT; ++bar) {
    const double barStart = START_OFFSET + bar * BAR_SECONDS;
    const auto& pattern = PATTERNS[(bar * 5 + bar / 3) % PATTERNS.size()];
    const bool slideBar = bar % 8 == 0;
    if (slideBar) {
      const int startLane = (bar / 8) % 3;
      Note n{std::round(barStart * 10000.0) / 10000.0, startLane, NoteKind::Slide, 1.3};
      const int route[5] = {startLane,(startLane+1)%3,(startLane+2)%3,(startLane+1)%3,startLane};
      for (int i=0;i<5;i++) n.path.push_back({i/4.0,route[i]});
      notes_.push_back(std::move(n));
    }
    for (const auto& step : pattern) {
      const double hitTime = barStart + step.first * BEAT;
      if (slideBar && hitTime < barStart + 1.45) continue;
      NoteKind kind=NoteKind::Tap; double duration=0.0;
      if (holdCounter % 11 == 5 && step.first >= 1.0) { kind=NoteKind::Hold; duration=.8; }
      ++holdCounter;
      notes_.push_back({std::round(hitTime*10000.0)/10000.0,step.second,kind,duration});
    }
  }
  std::sort(notes_.begin(),notes_.end(),[](const Note&a,const Note&b){return a.hitTime<b.hitTime;});
  for (auto& n:notes_) {
    if(n.kind!=NoteKind::Hold) continue;
    const bool blocked=std::any_of(notes_.begin(),notes_.end(),[&](const Note&o){
      return &o!=&n && o.lane==n.lane && n.hitTime<o.hitTime && o.hitTime<=n.hitTime+n.duration+.12;
    });
    if(blocked){n.kind=NoteKind::Tap;n.duration=0.0;}
  }
}

Grade Engine::timingGrade(double delta) {
  const double a = std::abs(delta);
  if (a <= .045) return Grade::Perfect;
  if (a <= .085) return Grade::Great;
  if (a <= .125) return Grade::Good;
  return Grade::Miss;
}
Grade Engine::completionGrade(double f) {
  if (f >= .90) return Grade::Perfect;
  if (f >= .75) return Grade::Great;
  if (f >= .50) return Grade::Good;
  return Grade::Miss;
}

void Engine::finish(Note& n, Grade g) {
  if (n.judged) return;
  n.judged = true; n.state = NoteState::Done; n.grade = g;
  ++totalJudged_;
  ++judgements_[gradeIndex(g)];
  if (g == Grade::Miss) { combo_ = 0; return; }
  const int base = g == Grade::Perfect ? 1000 : (g == Grade::Great ? 800 : 500);
  score_ += base + (n.kind == NoteKind::Slide ? 500 : 0) + std::min(combo_, 100) * 3;
  ++combo_;
  maxCombo_ = std::max(maxCombo_, combo_);
}

bool Engine::pressLane(int lane, double time) {
  if(lane<0||lane>2||pressed_[lane]) return false;
  pressed_[lane]=true;
  std::vector<std::size_t> candidates;
  for(std::size_t i=0;i<notes_.size();++i){
    const auto& n=notes_[i];
    const double window=n.kind==NoteKind::Hold?.28:.17;
    if(!n.judged&&n.state==NoteState::Waiting&&n.lane==lane&&std::abs(n.hitTime-time)<=window)candidates.push_back(i);
  }
  if(candidates.empty()) return false;
  std::stable_sort(candidates.begin(),candidates.end(),[&](std::size_t a,std::size_t b){
    const bool ah=notes_[a].kind==NoteKind::Hold,bh=notes_[b].kind==NoteKind::Hold;
    if(ah!=bh)return ah;
    return std::abs(notes_[a].hitTime-time)<std::abs(notes_[b].hitTime-time);
  });
  Note& n=notes_[candidates.front()];
  const double delta=time-n.hitTime;
  const double gradedDelta=n.kind==NoteKind::Hold?std::clamp(delta,-.125,.125):delta;
  const Grade g=timingGrade(gradedDelta);
  if(g==Grade::Miss)return false;
  n.grade=g;
  if(n.kind==NoteKind::Tap)finish(n,g);
  else if(n.kind==NoteKind::Hold)n.state=NoteState::Holding;
  else {
    n.state=NoteState::Sliding; activeSlideIndex_=static_cast<int>(candidates.front());
    slideProgress_=0;slideFailed_=false;slideOffPathSince_=-1;
    score_+=250;
  }
  return true;
}

void Engine::releaseLane(int lane,double time){
  if(lane<0||lane>2)return;
  pressed_[lane]=false;
  for(auto& n:notes_){
    if(n.judged||n.kind!=NoteKind::Hold||n.lane!=lane||n.state!=NoteState::Holding)continue;
    if(time<n.hitTime+n.duration)finish(n,Grade::Miss);
    else finish(n,n.grade==Grade::None?Grade::Perfect:n.grade);
  }
}

void Engine::setGeometry(double judgeY,double lane0,double lane1,double lane2){
  judgeY_=judgeY;laneX_={lane0,lane1,lane2};
}

void Engine::updateSlideProgress(double x,double y,double time){
  if(activeSlideIndex_<0||activeSlideIndex_>=static_cast<int>(notes_.size()))return;
  const Note& n=notes_[activeSlideIndex_];
  if(n.judged||n.path.size()<2)return;
  const double offset=NOTE_SPEED*BEAT*3.25/4.0;
  const double headY=judgeY_-(n.path.size()-1)*offset-(n.hitTime-time)*NOTE_SPEED;
  std::vector<std::pair<double,double>> points;
  for(const auto& entry:n.path)points.push_back({laneX_[entry.second],headY+entry.first*(n.path.size()-1)*offset});
  std::reverse(points.begin(),points.end());
  double bestDistance=std::numeric_limits<double>::infinity(),bestIndex=slideProgress_;
  for(std::size_t i=0;i+1<points.size();++i){
    const auto [x0,y0]=points[i];const auto [x1,y1]=points[i+1];
    const double vx=x1-x0,vy=y1-y0,len=vx*vx+vy*vy;if(!len)continue;
    const double t=std::clamp(((x-x0)*vx+(y-y0)*vy)/len,0.0,1.0);
    const double px=x0+t*vx,py=y0+t*vy,dist=std::hypot(x-px,y-py);
    const double routeProgress=i+t;
    if(dist<bestDistance&&routeProgress>=slideProgress_-.2){bestDistance=dist;bestIndex=routeProgress;}
  }
  if(bestDistance<=122&&bestIndex>slideProgress_)slideProgress_=bestIndex;
  if(bestDistance>122){if(slideOffPathSince_<0)slideOffPathSince_=time;slideFailed_=(time-slideOffPathSince_)>.55;}
  else {slideOffPathSince_=-1;slideFailed_=false;}
}

double Engine::slideProgress()const{return slideProgress_;}
bool Engine::slideFailed()const{return slideFailed_;}
int Engine::activeSlideIndex()const{return activeSlideIndex_;}

void Engine::completeSlide(double completion,double){
  if(activeSlideIndex_<0||activeSlideIndex_>=static_cast<int>(notes_.size()))return;
  Note& n=notes_[activeSlideIndex_];
  if(!n.judged)finish(n,(!slideFailed_&&completion>=n.path.size()-1-1.10)?(n.grade==Grade::None?Grade::Good:n.grade):Grade::Miss);
  activeSlideIndex_=-1;
}

void Engine::update(double time){
  lastTime_=time;
  for(auto& n:notes_){
    if(n.judged)continue;
    if(n.state==NoteState::Waiting){
      const double late=n.kind==NoteKind::Hold?.28:.145;
      if(time>n.hitTime+late)finish(n,Grade::Miss);
    }else if(n.kind==NoteKind::Hold&&n.state==NoteState::Holding&&time>=n.hitTime+n.duration){
      finish(n,pressed_[n.lane]?(n.grade==Grade::None?Grade::Good:n.grade):Grade::Miss);
    }
  }
  if(activeSlideIndex_>=0&&activeSlideIndex_<static_cast<int>(notes_.size())){
    const Note& n=notes_[activeSlideIndex_];
    const double duration=(n.path.size()-1)*NOTE_SPEED*BEAT*3.25/4.0/NOTE_SPEED;
    if(time>=n.hitTime+duration)completeSlide(slideProgress_,time);
  }
}

std::size_t Engine::noteCount() const { return notes_.size(); }
Note Engine::note(std::size_t i) const { return notes_.at(i); }
std::size_t Engine::pathSize(std::size_t i) const { return notes_.at(i).path.size(); }
double Engine::pathTime(std::size_t i,std::size_t p) const { return notes_.at(i).path.at(p).first; }
int Engine::pathLane(std::size_t i,std::size_t p) const { return notes_.at(i).path.at(p).second; }
int Engine::score() const { return score_; }
int Engine::combo() const { return combo_; }
int Engine::maxCombo() const { return maxCombo_; }
int Engine::totalJudged() const { return totalJudged_; }
int Engine::judgementCount(Grade g) const { return judgements_[gradeIndex(g)]; }
double Engine::accuracy() const {
  if (!totalJudged_) return 100.0;
  return (judgements_[0] + judgements_[1] * .8 + judgements_[2] * .5) * 100.0 / totalJudged_;
}
const char* Engine::gradeName(Grade g) {
  switch (g) {
    case Grade::Perfect: return "PERFECT";
    case Grade::Great: return "GREAT";
    case Grade::Good: return "GOOD";
    case Grade::Miss: return "MISS";
    default: return "";
  }
}
}
