use iced::widget::{
    button, column, container, row, scrollable, slider, text, text_input, Column, Row, Space,
};
use iced::{Alignment, Background, Border, Color, Element, Length, Task, Theme};
use serde_json::Value;
use std::fs;
use std::path::PathBuf;

const BG_BASE: Color = Color::from_rgb(0.05, 0.05, 0.06);
const BG_SURFACE: Color = Color::from_rgb(0.09, 0.09, 0.11);
const BG_PLAYER: Color = Color::from_rgb(0.07, 0.07, 0.09);
const TEXT_PRIMARY: Color = Color::from_rgb(0.95, 0.95, 0.97);
const TEXT_MUTED: Color = Color::from_rgb(0.60, 0.60, 0.66);
const ACCENT: Color = Color::from_rgb(0.24, 0.85, 0.56);

fn main() -> iced::Result {
    iced::application("Flux (Native Rust)", FluxApp::update, FluxApp::view)
        .theme(|_| Theme::Dark)
        .window_size((1180.0, 760.0))
        .run_with(FluxApp::new)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NavPage {
    Home,
    Search,
    Library,
}

#[derive(Debug, Clone)]
struct Track {
    title: String,
    artist: String,
    duration_secs: u32,
}

#[derive(Debug, Clone)]
struct Playlist {
    name: String,
    track_count: usize,
}

fn load_flux_library() -> (Vec<Track>, Vec<Playlist>) {
    let path: Option<PathBuf> = dirs::data_dir().map(|d| d.join("SSpotify").join("library.json"));
    if let Some(p) = path {
        if let Ok(raw) = fs::read_to_string(p) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                let tracks = val
                    .get("tracks")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .take(200)
                            .map(|t| Track {
                                title: t
                                    .get("title")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("Sin título")
                                    .to_string(),
                                artist: t
                                    .get("artist")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("Artista")
                                    .to_string(),
                                duration_secs: t
                                    .get("duration")
                                    .and_then(|v| v.as_u64())
                                    .unwrap_or(0) as u32,
                            })
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();

                let playlists = val
                    .get("playlists")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .map(|pl| Playlist {
                                name: pl
                                    .get("name")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("Playlist")
                                    .to_string(),
                                track_count: pl
                                    .get("trackIds")
                                    .and_then(|v| v.as_array())
                                    .map(|a| a.len())
                                    .unwrap_or(0),
                            })
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();

                if !tracks.is_empty() || !playlists.is_empty() {
                    return (tracks, playlists);
                }
            }
        }
    }

    (
        vec![
            Track {
                title: "Pure Speed, Pure Sound".into(),
                artist: "Flux Native Engine".into(),
                duration_secs: 204,
            },
            Track {
                title: "Zero WebView2".into(),
                artist: "Rust + iced".into(),
                duration_secs: 185,
            },
            Track {
                title: "Instant Streaming".into(),
                artist: "InnerTube + HTTP Range".into(),
                duration_secs: 218,
            },
        ],
        Vec::new(),
    )
}

#[derive(Debug, Clone)]
enum Message {
    Navigate(NavPage),
    SearchChanged(String),
    SelectTrack(usize),
    TogglePlay,
    PrevTrack,
    NextTrack,
    SeekChanged(f32),
    VolumeChanged(f32),
}

struct FluxApp {
    page: NavPage,
    search_query: String,
    tracks: Vec<Track>,
    playlists: Vec<Playlist>,
    current_index: Option<usize>,
    is_playing: bool,
    position: f32,
    volume: f32,
}

impl FluxApp {
    fn new() -> (Self, Task<Message>) {
        let (tracks, playlists) = load_flux_library();
        let initial_idx = if tracks.is_empty() { None } else { Some(0) };

        (
            Self {
                page: NavPage::Home,
                search_query: String::new(),
                tracks,
                playlists,
                current_index: initial_idx,
                is_playing: false,
                position: 0.0,
                volume: 80.0,
            },
            Task::none(),
        )
    }

    fn update(&mut self, message: Message) -> Task<Message> {
        match message {
            Message::Navigate(page) => {
                self.page = page;
            }
            Message::SearchChanged(q) => {
                self.search_query = q;
            }
            Message::SelectTrack(idx) => {
                if idx < self.tracks.len() {
                    self.current_index = Some(idx);
                    self.is_playing = true;
                    self.position = 0.0;
                }
            }
            Message::TogglePlay => {
                if self.current_index.is_some() {
                    self.is_playing = !self.is_playing;
                }
            }
            Message::PrevTrack => {
                if let Some(i) = self.current_index {
                    let prev = if i == 0 { self.tracks.len() - 1 } else { i - 1 };
                    self.current_index = Some(prev);
                    self.position = 0.0;
                }
            }
            Message::NextTrack => {
                if let Some(i) = self.current_index {
                    let next = (i + 1) % self.tracks.len();
                    self.current_index = Some(next);
                    self.position = 0.0;
                }
            }
            Message::SeekChanged(val) => {
                self.position = val;
            }
            Message::VolumeChanged(val) => {
                self.volume = val;
            }
        }
        Task::none()
    }

    fn view(&self) -> Element<'_, Message> {
        let sidebar = self.view_sidebar();
        let main_content = self.view_main();
        let player_bar = self.view_player_bar();

        let body = row![sidebar, main_content].height(Length::Fill);

        container(column![body, player_bar])
            .width(Length::Fill)
            .height(Length::Fill)
            .style(|_| container::Style {
                background: Some(Background::Color(BG_BASE)),
                text_color: Some(TEXT_PRIMARY),
                ..Default::default()
            })
            .into()
    }

    fn view_sidebar(&self) -> Element<'_, Message> {
        let brand = text("Flux")
            .size(26)
            .color(ACCENT);

        let nav_item = |label: &'static str, page: NavPage| {
            let active = self.page == page;
            button(
                text(label)
                    .size(15)
                    .color(if active { TEXT_PRIMARY } else { TEXT_MUTED }),
            )
            .width(Length::Fill)
            .padding([10, 14])
            .style(move |_, _| button::Style {
                background: if active {
                    Some(Background::Color(Color::from_rgba(1.0, 1.0, 1.0, 0.08)))
                } else {
                    Some(Background::Color(Color::TRANSPARENT))
                },
                border: Border {
                    radius: 10.0.into(),
                    ..Default::default()
                },
                text_color: if active { TEXT_PRIMARY } else { TEXT_MUTED },
                ..Default::default()
            })
            .on_press(Message::Navigate(page))
        };

        let col = column![
            brand,
            Space::with_height(16),
            nav_item("Inicio", NavPage::Home),
            nav_item("Buscar", NavPage::Search),
            nav_item("Tu Biblioteca", NavPage::Library),
            Space::with_height(Length::Fill),
            text("iced + Rust (sin WebView2)")
                .size(11)
                .color(TEXT_MUTED),
        ]
        .spacing(6)
        .padding(16);

        container(col)
            .width(220)
            .height(Length::Fill)
            .style(|_| container::Style {
                background: Some(Background::Color(BG_SURFACE)),
                border: Border {
                    color: Color::from_rgba(1.0, 1.0, 1.0, 0.06),
                    width: 1.0,
                    radius: 0.0.into(),
                },
                ..Default::default()
            })
            .into()
    }

    fn view_main(&self) -> Element<'_, Message> {
        let heading = match self.page {
            NavPage::Home => "Inicio",
            NavPage::Search => "Buscar música",
            NavPage::Library => "Tu Biblioteca",
        };

        let mut content = Column::new()
            .spacing(16)
            .padding(24)
            .push(text(heading).size(28).color(TEXT_PRIMARY));

        if self.page == NavPage::Search {
            let input = text_input("Buscar canciones, artistas o playlists...", &self.search_query)
                .on_input(Message::SearchChanged)
                .padding(12)
                .size(15);
            content = content.push(input);
        }

        if self.page == NavPage::Library && !self.playlists.is_empty() {
            let mut pl_col = Column::new()
                .spacing(6)
                .push(text("Playlists").size(16).color(TEXT_MUTED));
            for pl in &self.playlists {
                pl_col = pl_col.push(
                    container(
                        row![
                            text(&pl.name)
                                .size(14)
                                .color(TEXT_PRIMARY)
                                .width(Length::Fill),
                            text(format!("{} canciones", pl.track_count))
                                .size(12)
                                .color(TEXT_MUTED),
                        ]
                        .align_y(Alignment::Center),
                    )
                    .padding([8, 12])
                    .style(|_| container::Style {
                        background: Some(Background::Color(Color::from_rgba(
                            1.0, 1.0, 1.0, 0.04,
                        ))),
                        border: Border {
                            radius: 8.0.into(),
                            ..Default::default()
                        },
                        ..Default::default()
                    }),
                );
            }
            content = content.push(pl_col);
        }

        let query = self.search_query.trim().to_lowercase();
        let mut list = Column::new().spacing(8);

        for (idx, tr) in self.tracks.iter().enumerate() {
            if self.page == NavPage::Search
                && !query.is_empty()
                && !tr.title.to_lowercase().contains(&query)
                && !tr.artist.to_lowercase().contains(&query)
            {
                continue;
            }
            let selected = self.current_index == Some(idx);
            let mins = tr.duration_secs / 60;
            let secs = tr.duration_secs % 60;
            let dur = format!("{mins}:{secs:02}");

            let row_btn = button(
                row![
                    column![
                        text(&tr.title)
                            .size(15)
                            .color(if selected { ACCENT } else { TEXT_PRIMARY }),
                        text(&tr.artist).size(12).color(TEXT_MUTED),
                    ]
                    .spacing(2)
                    .width(Length::Fill),
                    text(dur).size(13).color(TEXT_MUTED),
                ]
                .align_y(Alignment::Center)
                .padding([10, 14]),
            )
            .width(Length::Fill)
            .style(move |_, _| button::Style {
                background: Some(Background::Color(if selected {
                    Color::from_rgba(0.24, 0.85, 0.56, 0.12)
                } else {
                    Color::from_rgba(1.0, 1.0, 1.0, 0.04)
                })),
                border: Border {
                    radius: 10.0.into(),
                    ..Default::default()
                },
                ..Default::default()
            })
            .on_press(Message::SelectTrack(idx));

            list = list.push(row_btn);
        }

        content = content.push(scrollable(list).height(Length::Fill));

        container(content)
            .width(Length::Fill)
            .height(Length::Fill)
            .into()
    }

    fn view_player_bar(&self) -> Element<'_, Message> {
        let (title, artist, max_dur) = match self.current_index.and_then(|i| self.tracks.get(i)) {
            Some(tr) => (tr.title.as_str(), tr.artist.as_str(), tr.duration_secs as f32),
            None => ("Sin reproducción", "—", 1.0),
        };

        let now_playing = column![
            text(title).size(14).color(TEXT_PRIMARY),
            text(artist).size(12).color(TEXT_MUTED),
        ]
        .spacing(2)
        .width(Length::FillPortion(1));

        let play_label = if self.is_playing { "Pausa" } else { "Play" };
        let controls = Row::new()
            .spacing(10)
            .align_y(Alignment::Center)
            .push(button(text("⏮").size(14)).on_press(Message::PrevTrack))
            .push(
                button(text(play_label).size(14).color(BG_BASE))
                    .padding([8, 18])
                    .style(|_, _| button::Style {
                        background: Some(Background::Color(ACCENT)),
                        border: Border {
                            radius: 999.0.into(),
                            ..Default::default()
                        },
                        ..Default::default()
                    })
                    .on_press(Message::TogglePlay),
            )
            .push(button(text("⏭").size(14)).on_press(Message::NextTrack));

        let seek = slider(0.0..=max_dur, self.position, Message::SeekChanged)
            .width(Length::Fill);

        let center = column![controls, seek]
            .spacing(6)
            .align_x(Alignment::Center)
            .width(Length::FillPortion(2));

        let vol = row![
            text("Vol").size(12).color(TEXT_MUTED),
            slider(0.0..=100.0, self.volume, Message::VolumeChanged).width(100),
        ]
        .spacing(8)
        .align_y(Alignment::Center)
        .width(Length::FillPortion(1));

        container(
            row![now_playing, center, vol]
                .spacing(16)
                .align_y(Alignment::Center)
                .padding([12, 20]),
        )
        .width(Length::Fill)
        .height(82)
        .style(|_| container::Style {
            background: Some(Background::Color(BG_PLAYER)),
            border: Border {
                color: Color::from_rgba(1.0, 1.0, 1.0, 0.08),
                width: 1.0,
                radius: 0.0.into(),
            },
            ..Default::default()
        })
        .into()
    }
}
