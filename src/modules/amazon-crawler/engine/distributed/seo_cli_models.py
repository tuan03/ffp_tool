"""Durable Windows SEO authorizations and operator-selected queue snapshots."""
from sqlalchemy import Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column
from .coordinator_models import Base, JSON_VALUE


class SeoCliGrant(Base):
    __tablename__ = "seo_cli_grants"
    agent: Mapped[str] = mapped_column(String(64), primary_key=True)
    public_key: Mapped[str] = mapped_column(String(44))
    protected_token: Mapped[str] = mapped_column(Text)
    token_id: Mapped[str] = mapped_column(String(64))
    issued_store: Mapped[str] = mapped_column(String(100))


class SeoCliBatch(Base):
    __tablename__ = "seo_cli_batches"
    __table_args__ = (UniqueConstraint("active_agent"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    agent: Mapped[str] = mapped_column(String(64))
    active_agent: Mapped[str | None] = mapped_column(String(64), nullable=True)
    store: Mapped[str] = mapped_column(String(100), index=True)
    status: Mapped[str] = mapped_column(String(24))
    created: Mapped[int] = mapped_column(Integer)
    state: Mapped[dict] = mapped_column(JSON_VALUE)
