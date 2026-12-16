"""Request validation schemas."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator


class VoiceCreate(BaseModel):
    draft_id: str = Field(min_length=8, max_length=64)
    name: str = Field(min_length=1, max_length=80)
    description: str = Field(default="", max_length=240)
    language: str = Field(default="en", max_length=12)
    consent_accepted: bool
    consent_type: Literal["self", "permission", "synthetic"] = "self"
    consent_note: str = Field(default="", max_length=200)
    consent_audio_draft_id: str | None = Field(default=None, max_length=64)

    @field_validator("name")
    @classmethod
    def clean_name(cls, value: str) -> str:
        cleaned = " ".join(value.split())
        if not cleaned:
            raise ValueError("Give this voice a name.")
        if len(cleaned) > 60:
            raise ValueError("Keep the voice name under 60 characters.")
        return cleaned

    @field_validator("description", "consent_note")
    @classmethod
    def clean_text(cls, value: str) -> str:
        return " ".join((value or "").split())


class VoiceUpdate(BaseModel):
    name: str | None = Field(default=None, max_length=80)
    description: str | None = Field(default=None, max_length=240)
    consent_note: str | None = Field(default=None, max_length=200)

    @field_validator("name")
    @classmethod
    def clean_name(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = " ".join(value.split())
        if not cleaned:
            raise ValueError("Give this voice a name.")
        if len(cleaned) > 60:
            raise ValueError("Keep the voice name under 60 characters.")
        return cleaned

    @field_validator("description", "consent_note")
    @classmethod
    def clean_text(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return " ".join(value.split())


class VoiceReferenceReplace(BaseModel):
    draft_id: str = Field(min_length=8, max_length=64)


class GenerationSettings(BaseModel):
    model_config = ConfigDict(extra="ignore")

    temperature: float = 0.8
    top_p: float = 0.95
    top_k: int = 1000
    repetition_penalty: float = 1.2
    exaggeration: float = 0.5
    cfg_weight: float = 0.5
    min_p: float = 0.0
    norm_loudness: bool = True
    seed: int | None = None


class GenerationCreate(BaseModel):
    voice_id: str = Field(min_length=4, max_length=64)
    engine: Literal["nano", "turbo", "multilingual"]
    text: str = Field(min_length=1, max_length=8000)
    language: str = Field(default="en", max_length=12)
    settings: GenerationSettings = Field(default_factory=GenerationSettings)


class PrepareRequest(BaseModel):
    engine: Literal["nano", "turbo", "multilingual"]


class LoginRequest(BaseModel):
    email: str = Field(min_length=3, max_length=240)
    password: str = Field(min_length=1, max_length=300)


class ApiKeyCreate(BaseModel):
    name: str = Field(default="API key", max_length=80)


class PasswordChange(BaseModel):
    current_password: str = Field(min_length=1, max_length=300)
    new_password: str = Field(min_length=12, max_length=300)


class UserStatusUpdate(BaseModel):
    disabled: bool


class ProviderUpdate(BaseModel):
    api_key: str | None = Field(default=None, max_length=500)
    base_url: str | None = Field(default=None, max_length=300)
