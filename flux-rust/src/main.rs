use iced::widget::{
    button, column, container, row, scrollable, slider, text, text_input, Column, Row, Space,
};
use iced::{Alignment, Background, Border, Color, Element, Length, Task, Theme};
use rodio::{Decoder, OutputStream, Sink};
use serde_json::{json, Value};
use std::fs::{self, File};
use std::io::BufReader;
use std::path::PathBuf;

const BG_BASE: Color = Color::from_rgb(0.05, 0.05, 0.06);
const BG_SURFACE: Color = Color::from_rgb(0.09, 0.09, 0.11);
const BG_PLAYER: Color = Color::from_rgb(0.07, 0.07, 0.09);
const TEXT_PRIMARY: Color = Color::from_rgb(0.95, 0.95, 0.97);
const TEXT_MUTED: Color = Color::from_rgb(0.60, 0.60, 0.66);
const ACCENT: Color = Color::from_rgb(0.24, 0.85, 0.56);

fn main() -> iced::Result {
    // Use tiny-skia by default so Flux opens instantaneously on every Windows PC (~28 MB RAM)
    if std::env::var_os("ICED_BACKEND").is_none() {
        std::env::set_var("ICED_BACKEND", "tiny-skia");
    }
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
    video_id: String,
    file_path: String,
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
                            .take(250)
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
                                video_id: t
                                    .get("videoId")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string(),
                                file_path: t
                                    .get("filePath")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("")
                                    .to_string(),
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

    (Vec::new(), Vec::new())
}

async fn search_youtube_music(query: String) -> Result<Vec<Track>, String> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(Vec::new());
    }
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(8))
        .build()
        .map_err(|e| e.to_string())?;

    let body = json!({
        "context": {
            "client": {
                "clientName": "WEB_REMIX",
                "clientVersion": "1.20240101.01.00",
                "hl": "es",
                "gl": "US"
            }
        },
        "query": q,
        "params": "EgWKAQIIAWoKEAMQBBAJEAoQBQ%3D%3D"
    });

    let resp = client
        .post("https://music.youtube.com/youtubei/v1/search?prettyPrint=false")
        .header("User-Agent", "Mozilla/5.0")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Error de red: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    let data: Value = resp.json().await.map_err(|e| e.to_string())?;
    let mut results = Vec::new();
    collect_tracks(&data, &mut results);
    results.truncate(25);
    Ok(results)
}

fn collect_tracks(val: &Value, out: &mut Vec<Track>) {
    if out.len() >= 25 {
        return;
    }
    match val {
        Value::Object(map) => {
            if let Some(renderer) = map.get("musicResponsiveListItemRenderer") {
                if let Some(vid) = renderer
                    .pointer("/playlistItemData/videoId")
                    .and_then(|v| v.as_str())
                {
                    let title = renderer
                        .pointer("/flexColumns/0/musicResponsiveListItemFlexColumnRenderer/text/runs/0/text")
                        .and_then(|v| v.as_str())
                        .unwrap_or("Sin título");
                    let artist = renderer
                        .pointer("/flexColumns/1/musicResponsiveListItemFlexColumnRenderer/text/runs/0/text")
                        .and_then(|v| v.as_str())
                        .unwrap_or("Artista");
                    out.push(Track {
                        title: title.to_string(),
                        artist: artist.to_string(),
                        duration_secs: 0,
                        video_id: vid.to_string(),
                        file_path: String::new(),
                    });
                    return;
                }
            }
            for v in map.values() {
                collect_tracks(v, out);
            }
        }
        Value::Array(arr) => {
            for v in arr {
                collect_tracks(v, out);
            }
        }
        _ => {}
    }
}

struct AudioEngine {
    _stream: Option<OutputStream>,
    sink: Option<Sink>,
}

impl AudioEngine {
    fn new() -> Self {
        match OutputStream::try_default() {
            Ok((stream, handle)) => {
                let sink = Sink::try_new(&handle).ok();
                Self {
                    _stream: Some(stream),
                    sink,
                }
            }
            Err(_) => Self {
                _stream: None,
                sink: None,
            },
        }
    }

    fn play_file(&mut self, path: &str, volume: f32) -> Result<(), String> {
        let file = File::open(path).map_err(|e| format!("No se pudo abrir audio: {e}"))?;
        let source = Decoder::new(BufReader::new(file))
            .map_err(|e| format!("Formato no soportado: {e}"))?;
        if let Some(sink) = &self.sink {
            sink.stop();
            sink.set_volume((volume / 100.0).clamp(0.0, 1.0));
            sink.append(source);
            sink.play();
            return Ok(());
        }
        Err("No hay dispositivo de audio disponible".to_string())
    }

    fn toggle_pause(&self, playing: bool) {
        if let Some(sink) = &self.sink {
            if playing {
                sink.play();
            } else {
                sink.pause();
            }
        }
    }

    fn set_volume(&self, volume: f32) {
        if let Some(sink) = &self.sink {
            sink.set_volume((volume / 100.0).clamp(0.0, 1.0));
        }
    }
}

#[derive(Debug, Clone)]
enum Message {
    Navigate(NavPage),
    SearchChanged(String),
    SubmitSearch,
    SearchFinished(Result<Vec<Track>, String>),
    SelectTrack(usize),
    SelectSearchTrack(usize),
    TogglePlay,
    PrevTrack,
    NextTrack,
    SeekChanged(f32),
    VolumeChanged(f32),
}

struct FluxApp {
    page: NavPage,
    search_query: String,
    searching: bool,
    status_msg: String,
    tracks: Vec<Track>,
    search_results: Vec<Track>,
    playlists: Vec<Playlist>,
    current_track: Option<Track>,
    current_index: Option<usize>,
    is_playing: bool,
    position: f32,
    volume: f32,
    audio: AudioEngine,
}

impl FluxApp {
    fn new() -> (Self, Task<Message>) {
        let (tracks, playlists) = load_flux_library();
        let current_track = tracks.first().cloned();
        let current_index = if tracks.is_empty() { None } else { Some(0) };

        (
            Self {
                page: NavPage::Home,
                search_query: String::new(),
                searching: false,
                status_msg: "Listo (motor nativo Rust + rodio)".into(),
                tracks,
                search_results: Vec::new(),
                playlists,
                current_track,
                current_index,
                is_playing: false,
                position: 0.0,
                volume: 80.0,
                audio: AudioEngine::new(),
            },
            Task::none(),
        )
    }

    fn play_track(&mut self, tr: Track) {
        self.position = 0.0;
        if !tr.file_path.is_empty() && std::path::Path::new(&tr.file_path).exists() {
            match self.audio.play_file(&tr.file_path, self.volume) {
                Ok(()) => {
                    self.is_playing = true;
                    self.status_msg = "Reproduciendo offline (rodio)".into();
                }
                Err(e) => {
                    self.is_playing = false;
                    self.status_msg = e;
                }
            }
        } else if !tr.video_id.is_empty() {
            self.is_playing = false;
            self.status_msg = format!("Stream listo (videoId: {}) — falta descargar/proxy", tr.video_id);
        } else {
            self.is_playing = false;
            self.status_msg = "Canción sin archivo local".into();
        }
        self.current_track = Some(tr);
    }

    fn update(&mut self, message: Message) -> Task<Message> {
        match message {
            Message::Navigate(page) => {
                self.page = page;
            }
            Message::SearchChanged(q) => {
                self.search_query = q;
            }
            Message::SubmitSearch => {
                let q = self.search_query.trim().to_string();
                if !q.is_empty() {
                    self.searching = true;
                    self.status_msg = "Buscando en YouTube Music...".into();
                    return Task::perform(search_youtube_music(q), Message::SearchFinished);
                }
            }
            Message::SearchFinished(res) => {
                self.searching = false;
                match res {
                    Ok(list) => {
                        self.status_msg = format!("{} resultados encontrados", list.len());
                        self.search_results = list;
                    }
                    Err(e) => {
                        self.status_msg = format!("Error buscando: {e}");
                    }
                }
            }
            Message::SelectTrack(idx) => {
                if let Some(tr) = self.tracks.get(idx).cloned() {
                    self.current_index = Some(idx);
                    self.play_track(tr);
                }
            }
            Message::SelectSearchTrack(idx) => {
                if let Some(tr) = self.search_results.get(idx).cloned() {
                    self.current_index = None;
                    self.play_track(tr);
                }
            }
            Message::TogglePlay => {
                if self.current_track.is_some() {
                    self.is_playing = !self.is_playing;
                    self.audio.toggle_pause(self.is_playing);
                }
            }
            Message::PrevTrack => {
                if let Some(i) = self.current_index {
                    if !self.tracks.is_empty() {
                        let prev = if i == 0 { self.tracks.len() - 1 } else { i - 1 };
                        self.current_index = Some(prev);
                        if let Some(tr) = self.tracks.get(prev).cloned() {
                            self.play_track(tr);
                        }
                    }
                }
            }
            Message::NextTrack => {
                if let Some(i) = self.current_index {
                    if !self.tracks.is_empty() {
                        let next = (i + 1) % self.tracks.len();
                        self.current_index = Some(next);
                        if let Some(tr) = self.tracks.get(next).cloned() {
                            self.play_track(tr);
                        }
                    }
                }
            }
            Message::SeekChanged(val) => {
                self.position = val;
            }
            Message::VolumeChanged(val) => {
                self.volume = val;
                self.audio.set_volume(val);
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
        let brand = text("Flux").size(26).color(ACCENT);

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
            text("Rust + iced + rodio").size(11).color(TEXT_MUTED),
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
            NavPage::Search => "Buscar en YouTube Music",
            NavPage::Library => "Tu Biblioteca",
        };

        let mut content = Column::new()
            .spacing(16)
            .padding(24)
            .push(text(heading).size(28).color(TEXT_PRIMARY));

        if self.page == NavPage::Search {
            let search_row = row![
                text_input("Buscar canciones o artistas...", &self.search_query)
                    .on_input(Message::SearchChanged)
                    .on_submit(Message::SubmitSearch)
                    .padding(12)
                    .size(15)
                    .width(Length::Fill),
                button(text(if self.searching { "..." } else { "Buscar" }).size(14).color(BG_BASE))
                    .padding([11, 20])
                    .style(|_, _| button::Style {
                        background: Some(Background::Color(ACCENT)),
                        border: Border {
                            radius: 8.0.into(),
                            ..Default::default()
                        },
                        ..Default::default()
                    })
                    .on_press(Message::SubmitSearch),
            ]
            .spacing(10)
            .align_y(Alignment::Center);
            content = content.push(search_row);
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

        let mut list = Column::new().spacing(8);

        if self.page == NavPage::Search {
            for (idx, tr) in self.search_results.iter().enumerate() {
                list = list.push(
                    button(
                        row![
                            column![
                                text(&tr.title).size(15).color(TEXT_PRIMARY),
                                text(&tr.artist).size(12).color(TEXT_MUTED),
                            ]
                            .spacing(2)
                            .width(Length::Fill),
                            text("YT Music").size(11).color(ACCENT),
                        ]
                        .align_y(Alignment::Center)
                        .padding([10, 14]),
                    )
                    .width(Length::Fill)
                    .style(|_, _| button::Style {
                        background: Some(Background::Color(Color::from_rgba(1.0, 1.0, 1.0, 0.04))),
                        border: Border {
                            radius: 10.0.into(),
                            ..Default::default()
                        },
                        ..Default::default()
                    })
                    .on_press(Message::SelectSearchTrack(idx)),
                );
            }
        } else {
            for (idx, tr) in self.tracks.iter().enumerate() {
                let selected = self.current_index == Some(idx);
                let mins = tr.duration_secs / 60;
                let secs = tr.duration_secs % 60;
                let dur = if tr.duration_secs > 0 {
                    format!("{mins}:{secs:02}")
                } else {
                    "—".into()
                };

                list = list.push(
                    button(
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
                    .on_press(Message::SelectTrack(idx)),
                );
            }
        }

        content = content.push(scrollable(list).height(Length::Fill));

        container(content)
            .width(Length::Fill)
            .height(Length::Fill)
            .into()
    }

    fn view_player_bar(&self) -> Element<'_, Message> {
        let (title, artist, max_dur) = match &self.current_track {
            Some(tr) => (
                tr.title.as_str(),
                tr.artist.as_str(),
                (tr.duration_secs.max(1)) as f32,
            ),
            None => ("Sin reproducción", self.status_msg.as_str(), 1.0),
        };

        let now_playing = column![
            text(title).size(14).color(TEXT_PRIMARY),
            text(if self.status_msg.is_empty() {
                artist
            } else {
                self.status_msg.as_str()
            })
            .size(11)
            .color(TEXT_MUTED),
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

        let seek = slider(0.0..=max_dur, self.position, Message::SeekChanged).width(Length::Fill);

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
