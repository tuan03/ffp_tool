"""Server-owned ASIN discovery runs and review decisions."""
from sqlalchemy import String, Integer
from sqlalchemy.orm import Mapped, mapped_column
from .coordinator_models import Base, JSON_VALUE


class DiscoveryProfile(Base):
    __tablename__ = "crawler_discovery_profiles"
    store: Mapped[str] = mapped_column(String(120), primary_key=True)
    niche: Mapped[str] = mapped_column(String(200))


class DiscoveryRun(Base):
    __tablename__ = "crawler_discovery_runs"
    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    store: Mapped[str] = mapped_column(String(120), index=True)
    agent: Mapped[str] = mapped_column(String(64), index=True)
    status: Mapped[str] = mapped_column(String(20))
    lease: Mapped[str] = mapped_column(String(32), default="")
    created: Mapped[int] = mapped_column(Integer)
    state: Mapped[dict] = mapped_column(JSON_VALUE)


class DiscoveryCandidate(Base):
    __tablename__ = "crawler_discovery_candidates"
    run_id: Mapped[str] = mapped_column(String(32), primary_key=True)
    asin: Mapped[str] = mapped_column(String(10), primary_key=True)
    store: Mapped[str] = mapped_column(String(120), index=True)
    decision: Mapped[str] = mapped_column(String(12), default="")
    details: Mapped[dict] = mapped_column(JSON_VALUE)
